import { Data, Effect, Option, Result } from "effect";
import type { JazzDb, JazzError, JazzTransaction, JazzWriteRejected } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { SynzaPlanVersionPriceCurrency as Currency } from "#jazz/bindings/jazz.generated.ts";

import {
  decodePlansEffect,
  type FeatureConflict,
  type InvalidCatalog,
  type Plan,
  type Price,
} from "./declarations.ts";
import {
  type CatalogApp,
  findFeature,
  recordPublication,
  retainValidatedPlans,
} from "./retention.ts";
import {
  type AcceptedMappings,
  type MappingConflict,
  mappingReadiness,
  missingChoices,
  selectVersion,
} from "./selection.ts";
import type { BillingChoice } from "./versions.ts";

interface StorageIdentity {
  readonly type: string;
  readonly appId: string;
}

interface Context {
  readonly db: JazzDb;
  readonly tables: CatalogApp;
  readonly storage: StorageIdentity;
  readonly destination: string;
  readonly provider?: CatalogProvider;
}

type Display = "synced" | "failed" | "uncertain";
type PublicationError =
  | JazzError
  | JazzWriteRejected
  | MappingConflict
  | { readonly _tag: "ResourceInvalid" | "PublicationUnknown"; readonly reason: string };

export interface PublicationTarget {
  readonly planId: string;
  readonly planVersionId: string;
  readonly name: string;
  readonly missingPrices: (
    accepted: readonly BillingChoice[],
  ) => Result.Result<readonly Price[], MappingConflict>;
  readonly currency: Currency;
}

export type OnReady = (tx: JazzTransaction) => Effect.Effect<void, JazzError>;

export interface CatalogProvider {
  readonly mappings: AcceptedMappings;
  readonly synchronize: (
    db: JazzDb,
    target: PublicationTarget,
    onReady: OnReady,
  ) => Effect.Effect<
    { readonly display: Display } | { readonly display?: Display; readonly error: PublicationError }
  >;
}

interface PlanPreview {
  readonly plan: Plan;
  readonly change: "create" | "reuse" | "refuse";
  readonly retainedVersion: bigint | null;
  readonly selectableVersion: bigint | null;
  readonly ready: boolean;
  readonly refusals: readonly string[];
}

interface CatalogPreview {
  readonly storage: StorageIdentity;
  readonly destination: string;
  readonly currency: Currency;
  readonly plans: readonly PlanPreview[];
}

class ApprovalFailed extends Data.TaggedError("ApprovalFailed")<{ cause: unknown }> {}

// @lat: [[publishCatalog#Handle partial results and retry]]
interface PublishedVersion {
  readonly planId: string;
  readonly planVersionId: string;
  readonly version: bigint;
  readonly display?: Display;
}

interface ReadyVersion extends PublishedVersion {
  readonly status: "ready";
  readonly ready: true;
}

type PublicationVersion =
  | ReadyVersion
  | (PublishedVersion & {
      readonly status: "failed" | "uncertain";
      readonly ready: boolean | "unknown";
      readonly reason: string;
    })
  | {
      readonly planId: string;
      readonly status: "failed";
      readonly display?: never;
      readonly ready: "unknown";
      readonly reason: string;
    };

type PublicationResult =
  | {
      readonly status: "refused";
      readonly refusals: readonly string[];
      readonly versions: readonly [];
    }
  | { readonly status: "declined"; readonly versions: readonly [] }
  | { readonly status: "complete"; readonly versions: readonly ReadyVersion[] }
  | { readonly status: "partial" | "uncertain"; readonly versions: readonly PublicationVersion[] };

function previewVersion(row: Option.Option<{ readonly version: bigint }>) {
  return Option.getOrNull(Option.map(row, (item) => item.version));
}

function failureReason(error: PublicationError | FeatureConflict) {
  switch (error._tag) {
    case "ResourceInvalid":
    case "PublicationUnknown":
      return error.reason;
    case "MappingConflict":
    case "FeatureConflict":
      return error.message;
    case "JazzWriteRejected":
    case "JazzError": {
      const detail = error._tag === "JazzError" ? error.operation : error.code;
      return `Check storage before retrying publication (${detail}).`;
    }
  }
}

// @lat: [[stripe#Configuration and preview]]
export const publishCatalog = Effect.fnUntraced(function* (
  context: Context,
  declarations: readonly Plan[],
  currency: Currency,
  options: { readonly approve: (preview: CatalogPreview) => boolean | Promise<boolean> },
): Effect.fn.Return<
  PublicationResult,
  InvalidCatalog | ApprovalFailed | FeatureConflict | JazzError | JazzWriteRejected
> {
  const { db, tables, storage, destination, provider } = context;
  const plans = yield* decodePlansEffect(declarations);
  const preview = yield* billingTransaction(db, (tx) =>
    Effect.forEach(plans, (plan) =>
      Effect.gen(function* (): Effect.gen.Return<PlanPreview, JazzError> {
        const refusals: string[] = [];
        if (plan.prices && !provider)
          refusals.push(`Plan "${plan.id}" requires a payment provider.`);
        for (const inclusion of plan.includes) {
          yield* findFeature(tx, tables, inclusion, plan.id).pipe(
            Effect.catchTag("FeatureConflict", (error) => {
              refusals.push(error.message);
              return Effect.void;
            }),
          );
        }
        const isReady = (id: string) => {
          if (!plan.prices) return Effect.succeed(true);
          if (!provider) return Effect.succeed(false);
          return mappingReadiness(tx, id, plan.prices, provider.mappings).pipe(
            Effect.catchTag("MappingConflict", (error) => {
              refusals.push(`Plan "${plan.id}": ${error.message}`);
              return Effect.succeed(false);
            }),
          );
        };
        const { latest, offer, latestMatches } = yield* selectVersion(
          tx,
          tables,
          plan,
          currency,
          isReady,
        );
        const retainedVersion = previewVersion(latest);
        const selectableVersion = previewVersion(offer);
        return {
          plan,
          refusals,
          retainedVersion,
          selectableVersion,
          ready: retainedVersion !== null && retainedVersion === selectableVersion,
          change: refusals.length ? "refuse" : latestMatches ? "reuse" : "create",
        };
      }),
    ),
  );
  const approved = yield* Effect.tryPromise({
    try: async () =>
      options.approve({
        storage: { type: storage.type, appId: storage.appId },
        destination,
        currency,
        plans: structuredClone(preview),
      }),
    catch: (cause) => new ApprovalFailed({ cause }),
  });
  const refusals = preview.flatMap((item) => item.refusals);
  if (refusals.length) return { status: "refused", refusals, versions: [] };
  if (approved !== true) return { status: "declined", versions: [] };

  // @lat: [[publishCatalog#Handle partial results and retry]]
  const retained = yield* retainValidatedPlans(db, tables, plans, currency);
  const versions = yield* Effect.forEach(retained, (result, index) =>
    Effect.gen(function* (): Effect.gen.Return<PublicationVersion> {
      const { id: planId, name, prices } = plans[index];
      if (Result.isFailure(result)) {
        const error = result.failure;
        if (error._tag !== "UncertainRetention")
          return { planId, ready: "unknown", status: "failed", reason: failureReason(error) };

        const { version, planVersionId } = error;
        return {
          planId,
          version,
          planVersionId,
          ready: "unknown",
          status: "uncertain",
          reason: `Plan "${planId}": verify version ${version} before retrying publication.`,
        };
      }

      const { version, planVersionId } = result.success;
      const identity = { planId, version, planVersionId };
      if (!prices) return { ...identity, status: "ready", ready: true };
      if (!provider) return yield* Effect.die("Missing provider after approval");
      const outcome = yield* provider.synchronize(
        db,
        {
          planId,
          planVersionId,
          name: name ?? planId,
          currency,
          missingPrices: (accepted) => missingChoices(planVersionId, prices, accepted),
        },
        (tx) => recordPublication(tx, tables, planVersionId),
      );
      if (!("error" in outcome)) return { ...identity, ...outcome, status: "ready", ready: true };

      const { error, ...display } = outcome;
      const ready = yield* billingTransaction(db, (tx) =>
        mappingReadiness(tx, planVersionId, prices, provider.mappings),
      ).pipe(Effect.orElseSucceed(() => "unknown" as const));
      const uncertainWrite =
        error._tag === "JazzError" && error.operation === "serializableTransaction";
      return {
        ...identity,
        ...display,
        ready,
        status: uncertainWrite || error._tag === "PublicationUnknown" ? "uncertain" : "failed",
        reason: uncertainWrite
          ? "Verify stored mappings before retrying publication."
          : failureReason(error),
      };
    }),
  );
  if (versions.every((row) => row.status === "ready")) return { status: "complete", versions };
  if (versions.some((row) => row.status === "uncertain")) return { status: "uncertain", versions };
  return { status: "partial", versions };
});
