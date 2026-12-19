/* Preview the catalog and publish approved versions independently. */
import { Data, Effect, Option, Redacted, Result } from "effect";
import type { JazzDb, JazzError, JazzTransaction, JazzWriteRejected } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { AcceptanceUnknown } from "#jazz/billingTransaction.ts";
import type { SynzaPlanVersionPriceCurrency as Currency } from "#jazz/bindings/jazz.generated.ts";

import type { FeatureConflict, Plan, Price } from "./declarations.ts";
import { findFeature, recordPublication, retainCatalog } from "./retention.ts";
import type { CatalogApp } from "./retention.ts";
import { readyMappings, missingChoices, selectVersion } from "./selection.ts";
import type { AcceptedMappings, MappingConflict } from "./selection.ts";
import type { BillingChoice } from "./versions.ts";

// @lat: [[publishCatalog#Before push]]
export const publishCatalog = Effect.fnUntraced(function* (
  context: Context,
  plans: readonly Plan[],
  currency: Currency,
  options: PublicationApproval,
): Effect.fn.Return<
  PublicationResult,
  ApprovalFailed | FeatureConflict | JazzError | JazzWriteRejected | AcceptanceUnknown
> {
  const { storage, destination } = context;
  const preview = yield* previewPlans(context, plans, currency);
  const request = {
    storage: { type: storage.type, appId: storage.appId },
    destination,
    currency,
    plans: structuredClone(preview),
  };
  const approved = yield* Effect.tryPromise({
    try: async () => options.approve(request),
    catch: (cause) => new ApprovalFailed({ cause: Redacted.make(cause) }),
  });
  const refusals = preview.flatMap((item) => item.refusals);
  if (refusals.length) return { status: "refused", refusals, versions: [] };
  if (approved !== true) return { status: "declined", versions: [] };
  const versions = yield* publishVersions(context, plans, currency);
  if (versions.every((row) => row.status === "ready")) return { status: "complete", versions };
  if (versions.some((row) => row.status === "uncertain")) return { status: "uncertain", versions };
  return { status: "partial", versions };
});

function previewPlans(
  { db, tables, provider }: Context,
  plans: readonly Plan[],
  currency: Currency,
) {
  return billingTransaction(db, (tx) =>
    Effect.forEach(plans, (plan) =>
      Effect.gen(function* (): Effect.gen.Return<PlanPreview, JazzError> {
        const refusals: string[] = [];
        for (const inclusion of plan.includes) {
          yield* findFeature(tx, tables, inclusion, plan.id).pipe(
            Effect.catchTag("FeatureConflict", (error) => {
              refusals.push(error.message);
              return Effect.void;
            }),
          );
        }
        const readMappings = (id: string) => {
          if (!plan.prices) return Effect.succeed([]);
          return readyMappings(tx, id, plan.prices, provider.mappings).pipe(
            Effect.catchTag("MappingConflict", (error) => {
              refusals.push(`Plan "${plan.id}": ${error.message}`);
              return Effect.undefined;
            }),
          );
        };
        const { latest, offer, latestMatches } = yield* selectVersion(
          tx,
          tables,
          plan,
          currency,
          readMappings,
        );
        const retainedVersion = previewVersion(latest);
        const selectableVersion = previewVersion(Option.map(offer, (o) => o.planVersion));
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
}

// @lat: [[publishCatalog#Handle partial results and retry]]
const publishVersions = Effect.fnUntraced(function* (
  { db, tables, provider }: Context,
  plans: readonly Plan[],
  currency: Currency,
) {
  const retained = yield* retainCatalog(db, tables, plans, currency);
  return yield* Effect.forEach(retained, (result, index) =>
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
          cause: error.cause,
          reason: `Plan "${planId}": verify version ${version} before retrying publication.`,
        };
      }

      const { version, planVersionId } = result.success;
      const identity = { planId, version, planVersionId };
      if (!prices) return { ...identity, status: "ready", ready: true };
      const outcome = yield* publishPrices(
        { db, tables, provider },
        identity,
        name ?? planId,
        currency,
        prices,
      );
      if (!("error" in outcome)) return { ...identity, ...outcome, status: "ready", ready: true };

      const { error, ...display } = outcome;
      const ready = yield* billingTransaction(db, (tx) =>
        Effect.map(readyMappings(tx, planVersionId, prices, provider.mappings), Boolean),
      ).pipe(Effect.orElseSucceed(() => "unknown" as const));
      return {
        ...identity,
        ...display,
        ...((error._tag === "AcceptanceUnknown" ||
          error._tag === "ResourceInvalid" ||
          error._tag === "PublicationUnknown") &&
          error.cause && { cause: error.cause }),
        ready,
        status:
          error._tag === "AcceptanceUnknown" || error._tag === "PublicationUnknown"
            ? "uncertain"
            : "failed",
        reason: failureReason(error),
      };
    }),
  );
});

// @lat: [[catalogPublication#Acceptance boundaries]]
const publishPrices = Effect.fnUntraced(
  function* (
    { db, tables, provider }: Pick<Context, "db" | "tables" | "provider">,
    target: PublicationTarget,
    name: string,
    currency: Currency,
    prices: readonly Price[],
  ) {
    const { planVersionId } = target;
    const current = yield* billingTransaction(db, (tx) => provider.productState(tx, target));
    const missing = yield* Effect.fromResult(
      missingChoices(planVersionId, prices, current.choices),
    );
    const { productId, ...display } = yield* provider.syncProduct(current.productId, name);
    for (const price of missing) {
      const result = yield* Effect.result(
        Effect.gen(function* () {
          const priceId = yield* provider.createPrice(productId, currency, price);
          yield* billingTransaction(db, (tx) =>
            Effect.gen(function* () {
              const added = yield* provider.recordPrice(tx, target, { productId, priceId, price });
              if (!added) return;
              const remaining = yield* Effect.fromResult(
                missingChoices(planVersionId, prices, added),
              );
              if (!remaining.length) yield* recordPublication(tx, tables, planVersionId);
            }),
          );
        }),
      );
      if (Result.isFailure(result)) return { ...display, error: result.failure };
    }
    return display;
  },
  Effect.orElseSucceed((error) => ({ error })),
);

function previewVersion(row: Option.Option<{ readonly version: bigint }>) {
  return Option.getOrNull(Option.map(row, (item) => item.version));
}

function failureReason(error: PublicationError | FeatureConflict) {
  switch (error._tag) {
    case "AcceptanceUnknown":
      return "Verify stored mappings before retrying publication.";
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

interface StorageIdentity {
  readonly type: string;
  readonly appId: string;
}

interface Context {
  readonly db: JazzDb;
  readonly tables: CatalogApp;
  readonly storage: StorageIdentity;
  readonly destination: string;
  readonly provider: CatalogProvider;
}

interface DisplayResult {
  readonly display: "synced" | "failed" | "uncertain";
  readonly displayCause?: Redacted.Redacted<unknown>;
}
type PublicationError =
  | AcceptanceUnknown
  | JazzError
  | JazzWriteRejected
  | MappingConflict
  | {
      readonly _tag: "ResourceInvalid" | "PublicationUnknown";
      readonly reason: string;
      readonly cause?: Redacted.Redacted<unknown>;
    };

export interface PublicationTarget {
  readonly planId: string;
  readonly planVersionId: string;
}

export interface CatalogProvider {
  readonly mappings: AcceptedMappings;
  readonly productState: (
    tx: JazzTransaction,
    target: PublicationTarget,
  ) => Effect.Effect<
    { productId: Option.Option<string>; choices: readonly BillingChoice[] },
    JazzError | MappingConflict
  >;
  readonly syncProduct: (
    id: Option.Option<string>,
    name: string,
  ) => Effect.Effect<DisplayResult & { productId: string }, PublicationError>;
  readonly createPrice: (
    productId: string,
    currency: Currency,
    price: Price,
  ) => Effect.Effect<string, PublicationError>;
  readonly recordPrice: (
    tx: JazzTransaction,
    target: PublicationTarget,
    mapping: { productId: string; priceId: string; price: Price },
  ) => Effect.Effect<readonly BillingChoice[] | undefined, JazzError | MappingConflict>;
}

interface PlanPreview {
  readonly plan: Plan;
  readonly change: "create" | "reuse" | "refuse";
  readonly retainedVersion: bigint | null;
  readonly selectableVersion: bigint | null;
  readonly ready: boolean;
  readonly refusals: readonly string[];
}

export interface PublicationApproval {
  readonly approve: (preview: CatalogPreview) => boolean | Promise<boolean>;
}
export interface CatalogPreview {
  readonly storage: StorageIdentity;
  readonly destination: string;
  readonly currency: Currency;
  readonly plans: readonly PlanPreview[];
}

class ApprovalFailed extends Data.TaggedError("ApprovalFailed")<{
  cause: Redacted.Redacted<unknown>;
}> {}

// @lat: [[publishCatalog#Handle partial results and retry]]
interface PublishedVersion extends Partial<DisplayResult> {
  readonly planId: string;
  readonly planVersionId: string;
  readonly version: bigint;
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
      readonly cause?: Redacted.Redacted<unknown>;
    })
  | {
      readonly planId: string;
      readonly status: "failed";
      readonly display?: never;
      readonly ready: "unknown";
      readonly reason: string;
    };

export type PublicationResult =
  | {
      readonly status: "refused";
      readonly refusals: readonly string[];
      readonly versions: readonly [];
    }
  | { readonly status: "declined"; readonly versions: readonly [] }
  | { readonly status: "complete"; readonly versions: readonly ReadyVersion[] }
  | { readonly status: "partial" | "uncertain"; readonly versions: readonly PublicationVersion[] };
