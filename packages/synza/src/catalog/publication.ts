/* Inspect declared offers or synchronize them independently of the caller's preview. */
import { Data, Effect, Option, Redacted } from "effect";
import type { JazzDb, JazzError, JazzWriteRejected } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { AcceptanceUnknown, BillingReads } from "#jazz/billingTransaction.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import type { Plan } from "./declarations.ts";
import { checkedMappings } from "./mappings.ts";
import type { ReadMappings, MappingConflict, PriceMapping, ReferenceFailure } from "./mappings.ts";
import { isPriceList, sameCycle } from "./prices.ts";
import type { BillingChoice, Price } from "./prices.ts";
import { acceptVersion, matchingVersions } from "./versions.ts";
import type { Catalog, CatalogTables } from "./versions.ts";

// @lat: [[publishCatalog#Before push]]
export const previewCatalog = Effect.fnUntraced(function* (
  ctx: Resources & { tables: Pick<typeof app, "union"> },
) {
  const { catalog, tables, storage, destination, provider } = ctx;

  const plans = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const versions = yield* matchingVersions(tx, tables, catalog.entries);
      const paidIds = catalog.entries.flatMap(({ plan }) => {
        const version = versions.get(plan.id);
        return version && plan.prices?.length ? [version.id] : [];
      });
      const mappings =
        paidIds.length > 1 && provider.catalog.previewMappings
          ? yield* provider.catalog.previewMappings(tx, paidIds)
          : provider.catalog.mappings;
      const plans: PlanPreview[] = [];
      for (const entry of catalog.entries) {
        const { plan } = entry;
        const version = versions.get(plan.id);

        const prices = plan.prices ?? [];
        const refs =
          version && prices.length ? yield* checkedMappings(tx, version.id, prices, mappings) : [];
        const missing = missingPrices(prices, refs);

        const action = previewAction(plan, version, missing);
        plans.push({ plan, version: version?.version, action, missing });
      }
      return plans;
    }),
  );

  const preview: CatalogPreview = {
    storage: { type: storage.type, appId: storage.appId },
    destination,
    currency: catalog.currency,
    plans,
    hasChanges: plans.some((p) => p.action !== "unchanged"),
  };
  return preview;
});

// @lat: [[publishCatalog#Handle partial results and retry]]
export const syncCatalog = Effect.fnUntraced(function* ({
  db,
  tables,
  catalog,
  provider,
}: Resources) {
  const warnings: DisplayWarning[] = [];

  for (const entry of catalog.entries) {
    const { id, name, prices } = entry.plan;
    const failed = (error: SyncCause | ChoiceFailure) => {
      const { choice, display, cause } =
        error._tag === "ChoiceSyncFailed"
          ? error
          : { choice: undefined, display: undefined, cause: error };
      return new CatalogSyncFailed({
        planId: id,
        choice,
        warnings: display ? [...warnings, { planId: id, display }] : warnings,
        cause: Redacted.make(cause),
      });
    };
    const terms = yield* acceptVersion(db, tables, entry, catalog.currency).pipe(
      Effect.mapError(failed),
    );
    if (!prices) continue;

    const display = yield* provider.catalog
      .syncPlan({
        ...terms,
        planId: id,
        name: name ?? id,
        prices,
        currency: catalog.currency,
      })
      .pipe(Effect.mapError(failed));
    if (display) warnings.push({ planId: id, display });
  }

  return { warnings };
});

// @lat: [[catalogPublication#Acceptance boundaries]]
export function preparePlanSync<M extends PriceMapping>(
  { db, tables }: Pick<Resources, "db" | "tables">,
  offer: PaidOffer,
  read: ReadMappings<M>,
) {
  const { planId, planVersionId, version, prices, currency } = offer;

  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const current = yield* checkedMappings(tx, planVersionId, prices, read);
      const missing = missingPrices(prices, current);

      const prior =
        missing.length && version > 1n
          ? Option.getOrUndefined(
              yield* tx.one(
                tables.synza_plan_version
                  .where({ planId, version: { lt: version } })
                  .orderBy("version", "desc"),
              ),
            )
          : undefined;
      const previous = prior ? yield* read(tx, prior.id) : [];
      const compatible =
        prior?.priceCurrency === currency && isPriceList(prior.prices) ? prior.prices : [];

      const work: PlanSync<M> = {
        existing: current.at(0) ?? previous.at(0),
        rename: offer.nameChanged || (!current.length && (prior?.name ?? planId) !== offer.name),
        missing: missing.map((price) => ({
          price,
          reuse: compatible.some((p) => sameCycle(p, price) && p.amountCents === price.amountCents)
            ? previous.find((ref) => sameCycle(ref, price))
            : undefined,
        })),
      };
      return work;
    }),
  );
}

function previewAction(
  plan: Plan,
  version: { readonly name: string | null } | undefined,
  missing: readonly Price[],
): PlanPreview["action"] {
  if (!version) return "create";
  if (missing.length) return "sync";
  if (version.name !== (plan.name ?? null)) return "update";
  return "unchanged";
}

function missingPrices(prices: readonly Price[], refs: readonly PriceMapping[]) {
  return prices.filter((price) => !refs.some((ref) => sameCycle(price, ref)));
}

interface PlanSync<M> {
  readonly existing: M | undefined;
  readonly rename: boolean;
  readonly missing: readonly { readonly price: Price; readonly reuse: M | undefined }[];
}

interface Resources {
  readonly db: JazzDb;
  readonly tables: CatalogTables;
  readonly catalog: Catalog;
  readonly storage: { readonly type: string; readonly appId: string };
  readonly destination: string;
  readonly provider: { readonly catalog: CatalogProvider };
}

interface PlanPreview {
  readonly plan: Plan;
  readonly version: bigint | undefined;
  readonly action: "create" | "sync" | "update" | "unchanged";
  readonly missing: readonly Price[];
}

export interface CatalogPreview {
  readonly storage: Resources["storage"];
  readonly destination: string;
  readonly currency: Catalog["currency"];
  readonly hasChanges: boolean;
  readonly plans: readonly PlanPreview[];
}

export interface PaidOffer {
  readonly planId: string;
  readonly planVersionId: string;
  readonly version: bigint;
  readonly name: string;
  readonly nameChanged: boolean;
  readonly prices: readonly Price[];
  readonly currency: Catalog["currency"];
}

export type DisplayWarning = { readonly planId: string; readonly display: "failed" | "uncertain" };
type ProviderSyncError =
  | JazzError
  | JazzWriteRejected
  | AcceptanceUnknown
  | MappingConflict
  | ReferenceFailure
  | { readonly _tag: "ResourceInvalid" | "PublicationUnknown"; readonly reason: string };
type ChoiceFailure = {
  readonly _tag: "ChoiceSyncFailed";
  readonly choice: BillingChoice;
  readonly display: DisplayWarning["display"] | undefined;
  readonly cause: ProviderSyncError;
};
type SyncCause = ProviderSyncError | Effect.Error<ReturnType<typeof acceptVersion>>;
class CatalogSyncFailed extends Data.TaggedError("CatalogSyncFailed")<{
  planId: string;
  choice: BillingChoice | undefined;
  warnings: readonly DisplayWarning[];
  cause: Redacted.Redacted<SyncCause>;
}> {}

export interface CatalogProvider {
  readonly mappings: ReadMappings;
  /** Group local price references by requested Plan version ID. */
  readonly previewMappings?: (
    tx: BillingReads,
    planVersionIds: string[],
  ) => Effect.Effect<ReadonlyMap<string, readonly PriceMapping[]>, JazzError | ReferenceFailure>;
  readonly syncPlan: (
    offer: PaidOffer,
  ) => Effect.Effect<DisplayWarning["display"] | undefined, ProviderSyncError | ChoiceFailure>;
}
