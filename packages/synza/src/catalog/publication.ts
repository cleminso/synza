/* Preview the catalog and publish approved versions independently. */
import { Data, Effect, Option, Redacted, Result } from "effect";
import type { JazzDb, JazzError, JazzWriteRejected } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { AcceptanceUnknown } from "#jazz/billingTransaction.ts";
import type { SynzaPlanVersionPriceCurrency as Currency } from "#jazz/bindings/jazz.generated.ts";

import { compareFeature } from "./declarations.ts";
import type { FeatureConflict, Plan, Price } from "./declarations.ts";
import { readFeatures, retainCatalog } from "./retention.ts";
import type { CatalogApp } from "./retention.ts";
import { acceptedMappings } from "./selection.ts";
import type { AcceptedMappings, MappingConflict } from "./selection.ts";
import { findVersion, sameBillingChoice } from "./versions.ts";
import type { BillingChoice, Catalog } from "./versions.ts";

// @lat: [[publishCatalog#Before push]]
export const publishCatalog = Effect.fnUntraced(function* (
  context: PublicationResources,
  options: PublicationApproval,
): Effect.fn.Return<
  PublicationResult,
  ApprovalFailed | FeatureConflict | JazzError | JazzWriteRejected | AcceptanceUnknown
> {
  const { storage, destination, catalog } = context;
  const preview = yield* previewPlans(context);
  const request = {
    storage: { type: storage.type, appId: storage.appId },
    destination,
    currency: catalog.currency,
    plans: structuredClone(preview),
  };
  const approved = yield* Effect.tryPromise({
    try: async () => options.approve(request),
    catch: (cause) => new ApprovalFailed({ cause: Redacted.make(cause) }),
  });
  const refusals = preview.flatMap((item) => item.refusals);
  if (refusals.length) return { status: "refused", refusals, versions: [] };
  if (approved !== true) return { status: "declined", versions: [] };
  const versions = yield* publishVersions(context);
  if (versions.every((row) => row.status === "ready")) return { status: "complete", versions };
  if (versions.some((row) => row.status === "uncertain")) return { status: "uncertain", versions };
  return { status: "partial", versions };
});

function previewPlans({ db, tables, provider, catalog: { entries } }: PublicationResources) {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const features = yield* readFeatures(tx, tables, entries);
      const preview: PlanPreview[] = [];
      for (const entry of entries) {
        const { plan } = entry;
        const refusals: string[] = [];
        for (const inclusion of plan.includes) {
          const existing = features.get(inclusion.id);
          if (!existing) continue;
          const comparison = compareFeature(inclusion, existing, plan.id);
          if (comparison !== "match") refusals.push(comparison.message);
        }
        const version = Option.getOrUndefined(yield* findVersion(tx, tables, entry));
        const retainedVersion = version?.version ?? null;
        const accepted =
          plan.prices && version
            ? yield* acceptedMappings(tx, version.id, plan.prices, provider.catalog.mappings).pipe(
                Effect.catchTag("MappingConflict", (error) => {
                  refusals.push(`Plan "${plan.id}": ${error.message}`);
                  return Effect.succeed([]);
                }),
              )
            : [];
        const choices = readiness(plan.prices ?? [], accepted);
        preview.push({
          plan,
          refusals,
          retainedVersion,
          choices,
          ready: retainedVersion !== null && choices.every((c) => c.ready),
          change: refusals.length ? "refuse" : retainedVersion !== null ? "reuse" : "create",
        });
      }
      return preview;
    }),
  );
}

// @lat: [[publishCatalog#Handle partial results and retry]]
const publishVersions = Effect.fnUntraced(function* ({
  db,
  tables,
  provider: { catalog: provider },
  catalog,
}: PublicationResources) {
  const { currency, entries } = catalog;
  const retained = yield* retainCatalog(db, tables, catalog);
  return yield* Effect.forEach(retained, (result, index) =>
    Effect.gen(function* (): Effect.gen.Return<PublicationVersion> {
      const { id: planId, name, prices } = entries[index].plan;
      if (Result.isFailure(result)) {
        const error = result.failure;
        const choices = readiness(prices ?? [], undefined);
        if (error._tag !== "UncertainRetention")
          return {
            planId,
            choices,
            ready: "unknown",
            status: "failed",
            reason: failureReason(error),
          };

        const { version, planVersionId } = error;
        return {
          planId,
          choices,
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
      if (!prices) return { ...identity, choices: [], status: "ready", ready: true };
      const { failures, ...display } = yield* provider
        .publish(db, {
          planId,
          planVersionId,
          name: name ?? planId,
          nameChanged: result.success.nameChanged,
          currency,
          prices,
        })
        .pipe(
          Effect.orElseSucceed((error): ProviderResult => ({
            failures: prices.map((price) => ({ price, error })),
          })),
        );
      const error = failures.find((f) => uncertain(f.error))?.error ?? failures[0]?.error;
      if (!error)
        return {
          ...identity,
          ...display,
          choices: prices.map((price) => ({ ...price, ready: true })),
          status: "ready",
          ready: true,
        };
      const accepted = yield* billingTransaction(db, (tx) =>
        acceptedMappings(tx, planVersionId, prices, provider.mappings),
      ).pipe(Effect.orElseSucceed(() => undefined));
      const choices = readiness(prices, accepted).map((choice) => {
        const failure = failures.find((f) => sameBillingChoice(f.price, choice));
        return failure
          ? {
              ...choice,
              failure: uncertain(failure.error) ? ("uncertain" as const) : ("failed" as const),
              reason: failureReason(failure.error),
            }
          : choice;
      });
      return {
        ...identity,
        ...display,
        ...((error._tag === "AcceptanceUnknown" ||
          error._tag === "ResourceInvalid" ||
          error._tag === "PublicationUnknown") &&
          error.cause && { cause: error.cause }),
        choices,
        ready: accepted ? choices.every((c) => c.ready) : "unknown",
        status: uncertain(error) ? "uncertain" : "failed",
        reason: failureReason(error),
      };
    }),
  );
});

function uncertain(error: PublicationError) {
  return error._tag === "AcceptanceUnknown" || error._tag === "PublicationUnknown";
}

function readiness(
  prices: readonly Price[],
  accepted: readonly BillingChoice[] | undefined,
): ChoiceReadiness[] {
  return prices.map((price) => ({
    ...price,
    ready: accepted?.some((row) => sameBillingChoice(price, row)) ?? "unknown",
  }));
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

interface PublicationResources {
  readonly db: JazzDb;
  readonly tables: CatalogApp;
  readonly storage: StorageIdentity;
  readonly destination: string;
  readonly catalog: Catalog;
  readonly provider: { readonly catalog: CatalogProvider };
}

interface DisplayResult {
  readonly display: "synced" | "failed" | "uncertain";
  readonly displayCause?: Redacted.Redacted<unknown>;
}
export type PublicationError =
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
  readonly name: string;
  readonly nameChanged: boolean;
  readonly currency: Currency;
  readonly prices: readonly Price[];
}

interface ProviderResult extends Partial<DisplayResult> {
  readonly failures: readonly { readonly price: Price; readonly error: PublicationError }[];
}

export interface CatalogProvider {
  readonly mappings: AcceptedMappings;
  readonly publish: (
    db: JazzDb,
    target: PublicationTarget,
  ) => Effect.Effect<ProviderResult, PublicationError>;
}

interface PlanPreview {
  readonly plan: Plan;
  readonly change: "create" | "reuse" | "refuse";
  readonly retainedVersion: bigint | null;
  readonly choices: readonly ChoiceReadiness[];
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
type ChoiceReadiness = Price & {
  readonly ready: boolean | "unknown";
  readonly failure?: "failed" | "uncertain";
  readonly reason?: string;
};

interface PublishedVersion extends Partial<DisplayResult> {
  readonly planId: string;
  readonly choices: readonly ChoiceReadiness[];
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
      readonly choices: readonly ChoiceReadiness[];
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
