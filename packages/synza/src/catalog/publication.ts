/* Preview the catalog and publish approved versions independently. */
import { Data, Effect, Option, Redacted, Result } from "effect";
import type { JazzDb, JazzError, JazzWriteRejected } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { AcceptanceUnknown, BillingReads } from "#jazz/billingTransaction.ts";
import type { SynzaPlanVersionPriceCurrency as Currency } from "#jazz/bindings/jazz.generated.ts";

import { featureConflict } from "./declarations.ts";
import type { FeatureConflict, Inclusion, Plan } from "./declarations.ts";
import { findMappingConflict } from "./mappings.ts";
import type { ReadPriceMappings, MappingConflict } from "./mappings.ts";
import type { BillingChoice, Price } from "./prices.ts";
import { sameIntervalAndCount } from "./prices.ts";
import { acceptVersion, findMatchingVersion, readFeatures } from "./versions.ts";
import type { Catalog, CatalogEntry, CatalogTables } from "./versions.ts";

// @lat: [[publishCatalog#Before push]]
export const publishCatalog = Effect.fnUntraced(function* (
  context: PublicationResources,
  options: PublicationApproval,
): Effect.fn.Return<
  PublicationResult,
  ApprovalFailed | FeatureConflict | JazzError | JazzWriteRejected | AcceptanceUnknown
> {
  const { storage, destination, catalog, db, tables } = context;
  const features = new Map<string, { item: Inclusion; planId: string }>();
  for (const { plan } of catalog.entries) {
    for (const item of plan.includes) {
      if (!features.has(item.id)) features.set(item.id, { item, planId: plan.id });
    }
  }

  const ids = [...features.keys()];
  const offers = yield* previewCatalog(context, ids);
  const request = {
    storage: { type: storage.type, appId: storage.appId },
    destination,
    currency: catalog.currency,
    plans: structuredClone(offers.map(({ preview }) => preview)),
  };
  const approved = yield* Effect.tryPromise({
    try: async () => options.approve(request),
    catch: (cause) => new ApprovalFailed({ cause: Redacted.make(cause) }),
  });
  const refusals = offers.flatMap(({ preview }) => preview.refusals);
  if (refusals.length) return { status: "refused", refusals, versions: [] };
  if (approved !== true) return { status: "declined", versions: [] };

  if (features.size) {
    // @lat: [[catalog#Validate declarations]]
    const stored = yield* billingTransaction(db, (tx) => readFeatures(tx, tables, ids));
    for (const { item, planId } of features.values()) {
      const conflict = featureConflict(item, stored.get(item.id), planId);
      if (conflict) return yield* conflict;
    }
  }
  const versions: VersionPublicationResult[] = [];
  for (const offer of offers) versions.push(yield* publishPlan(context, offer));
  if (versions.every((row) => row.status === "ready")) return { status: "complete", versions };
  if (versions.some((row) => row.status === "uncertain")) return { status: "uncertain", versions };
  return { status: "partial", versions };
});

// @lat: [[publishCatalog#Handle partial results and retry]]
const publishPlan = Effect.fnUntraced(function* (
  { db, tables, provider, catalog }: PublicationResources,
  offer: PreviewedOffer,
): Effect.fn.Return<VersionPublicationResult> {
  const { entry, preview } = offer;
  const { id: planId, prices, name } = entry.plan;

  const accepted = yield* Effect.result(acceptVersion(db, tables, entry, catalog.currency));
  if (Result.isFailure(accepted)) return versionFailure(offer, accepted.failure);

  const { planVersionId, version, nameChanged } = accepted.success;
  const identity = { planId, planVersionId, version };
  if (!prices) return { ...identity, choices: [], ready: true, status: "ready" };

  const result = yield* Effect.result(
    provider.catalog.publish({ planId, planVersionId, prices, name: name ?? planId, nameChanged }),
  );
  if (Result.isFailure(result)) return mappingFailure(identity, preview, result.failure);

  if (!matchesDeclaredPrices(prices, result.success.choices))
    return mappingFailure(identity, preview);

  const { choices, ...details } = result.success;
  const failure = choices.find((c) => c.failure === "uncertain") ?? choices.find((c) => c.failure);
  const ready = choices.some((c) => c.ready === "unknown")
    ? "unknown"
    : choices.every((c) => c.ready);
  if (!failure && ready === true)
    return { ...identity, ...details, choices, ready, status: "ready" };
  return {
    ...identity,
    ...details,
    choices,
    ready,
    status: failure?.failure ?? "failed",
    reason: failure?.reason ?? "Missing billing mappings.",
  };
});

function versionFailure(
  { entry, preview, planVersionId }: PreviewedOffer,
  error: Effect.Error<ReturnType<typeof acceptVersion>>,
): VersionPublicationResult {
  const planId = entry.plan.id;
  const choices = preview.choices.map((c) => ({ ...c, ready: c.ready || ("unknown" as const) }));
  const ready = preview.ready || ("unknown" as const);

  if (error._tag === "AcceptanceUnknown" && error.attempted)
    return {
      planId,
      ...error.attempted,
      choices,
      ready,
      status: "uncertain",
      cause: error.cause,
      reason: `Plan "${planId}": verify version ${error.attempted.version} before retrying publication.`,
    };

  const failure = {
    planId,
    choices,
    status: "failed" as const,
    cause: publicationCause(error),
    reason:
      error._tag === "AcceptanceUnknown"
        ? "Verify stored Plan terms before retrying publication."
        : describePublicationFailure(error),
  };
  if (!planVersionId || preview.retainedVersion === null) return { ...failure, ready: "unknown" };
  return { ...failure, planVersionId, version: preview.retainedVersion, ready };
}

function matchesDeclaredPrices(prices: readonly Price[], choices: readonly ChoiceResult[]) {
  return (
    choices.length === prices.length &&
    choices.every(
      (choice, i) =>
        sameIntervalAndCount(choice, prices[i]) && choice.amountCents === prices[i].amountCents,
    )
  );
}

function mappingFailure(
  identity: Pick<PublishedVersion, "planId" | "planVersionId" | "version">,
  preview: PlanPreview,
  error?: PublicationError,
): VersionPublicationResult {
  const conflict = error?._tag === "MappingConflict";
  const report = error && publicationFailure(error);
  const status = error?._tag === "JazzError" ? "uncertain" : (report?.failure ?? "failed");
  const reason = report?.reason ?? "Missing billing mapping evidence.";
  const choices = preview.choices.map((c): ChoiceResult =>
    !conflict && c.ready === true ? c : { ...c, ready: "unknown", failure: status, reason },
  );

  return {
    ...identity,
    choices,
    ready: choices.every((c) => c.ready === true) ? true : "unknown",
    status,
    reason,
    cause: report?.cause,
  };
}

interface PreviewedOffer {
  readonly entry: CatalogEntry;
  readonly planVersionId: string | undefined;
  readonly preview: PlanPreview;
}

function previewCatalog({ db, tables, provider, catalog }: PublicationResources, ids: string[]) {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const features = ids.length ? yield* readFeatures(tx, tables, ids) : undefined;
      const offers: PreviewedOffer[] = [];

      for (const entry of catalog.entries) {
        const { plan } = entry;
        const refusals: string[] = [];
        for (const item of plan.includes) {
          const conflict = featureConflict(item, features?.get(item.id), plan.id);
          if (conflict) refusals.push(conflict.message);
        }

        const match = yield* findMatchingVersion(tx, tables, entry);
        const version = Option.getOrUndefined(match);
        const retainedVersion = version?.version ?? null;
        const choices = yield* previewChoices(tx, provider.catalog, plan, version?.id, refusals);

        offers.push({
          entry,
          planVersionId: version?.id,
          preview: {
            plan,
            refusals,
            retainedVersion,
            choices,
            ready: retainedVersion !== null && choices.every((c) => c.ready),
            change: refusals.length ? "refuse" : retainedVersion !== null ? "reuse" : "create",
          },
        });
      }
      return offers;
    }),
  );
}

const previewChoices = Effect.fnUntraced(function* (
  tx: BillingReads,
  provider: CatalogProvider,
  { id, prices }: Plan,
  planVersionId: string | undefined,
  refusals: string[],
) {
  if (!prices) return [];
  const unmapped = () => prices.map((price) => ({ ...price, ready: false }));
  if (!planVersionId) return unmapped();

  return yield* provider.mappings(tx, planVersionId).pipe(
    Effect.flatMap((accepted) => publicationChoices(planVersionId, prices, accepted)),
    Effect.catchTag("MappingConflict", (error) => {
      refusals.push(`Plan "${id}": ${error.message}`);
      return Effect.succeed(unmapped());
    }),
  );
});

// @lat: [[catalogPublication#Continuation and concurrency]]
export const publicationChoices = Effect.fnUntraced(function* (
  planVersionId: string,
  prices: readonly (Price | ChoiceResult)[],
  accepted: readonly BillingChoice[],
) {
  const conflict = findMappingConflict(planVersionId, prices, accepted);
  if (conflict) return yield* conflict;
  return prices.map((price): ChoiceResult =>
    "ready" in price && price.ready === true
      ? price
      : { ...price, ready: accepted.some((row) => sameIntervalAndCount(price, row)) },
  );
});

function publicationCause(
  error: PublicationError | Effect.Error<ReturnType<typeof acceptVersion>>,
): Redacted.Redacted<unknown> | undefined {
  if (error._tag === "JazzError" || error._tag === "JazzWriteRejected") return Redacted.make(error);
  return Redacted.isRedacted(error.cause) ? error.cause : undefined;
}

// @lat: [[publishCatalog#Handle partial results and retry]]
export function publicationFailure(error: PublicationError) {
  const uncertain = error._tag === "AcceptanceUnknown" || error._tag === "PublicationUnknown";
  return {
    failure: uncertain ? "uncertain" : "failed",
    reason: describePublicationFailure(error),
    cause: publicationCause(error),
  } as const;
}

function describePublicationFailure(error: PublicationError | FeatureConflict) {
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
  readonly tables: CatalogTables;
  readonly storage: StorageIdentity;
  readonly destination: string;
  readonly catalog: Catalog;
  readonly provider: { readonly catalog: CatalogProvider };
}

interface DisplayUpdateResult {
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

export interface PaidOffer {
  readonly planId: string;
  readonly planVersionId: string;
  readonly name: string;
  readonly nameChanged: boolean;
  readonly prices: readonly Price[];
}

export interface CatalogProvider {
  readonly mappings: ReadPriceMappings;
  readonly publish: (offer: PaidOffer) => Effect.Effect<
    Partial<DisplayUpdateResult> & {
      readonly choices: readonly ChoiceResult[];
      readonly cause?: Redacted.Redacted<unknown>;
    },
    PublicationError
  >;
}

interface PlanPreview {
  readonly plan: Plan;
  readonly change: "create" | "reuse" | "refuse";
  readonly retainedVersion: bigint | null;
  readonly choices: readonly ChoiceResult[];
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
export type ChoiceResult = Price & {
  readonly ready: boolean | "unknown";
  readonly failure?: "failed" | "uncertain";
  readonly reason?: string;
};

interface PublishedVersion extends Partial<DisplayUpdateResult> {
  readonly planId: string;
  readonly choices: readonly ChoiceResult[];
  readonly planVersionId: string;
  readonly version: bigint;
}

interface ReadyVersion extends PublishedVersion {
  readonly status: "ready";
  readonly ready: true;
}

type VersionPublicationResult =
  | ReadyVersion
  | (PublishedVersion & {
      readonly status: "failed" | "uncertain";
      readonly ready: boolean | "unknown";
      readonly reason: string;
      readonly cause?: Redacted.Redacted<unknown>;
    })
  | {
      readonly planId: string;
      readonly choices: readonly ChoiceResult[];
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
  | {
      readonly status: "partial" | "uncertain";
      readonly versions: readonly VersionPublicationResult[];
    };
