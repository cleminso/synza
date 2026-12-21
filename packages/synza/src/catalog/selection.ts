/* Select retained offers that match the host's terms and accepted mappings. */
import { Data, Effect, Option, Result } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import type { BillingReads } from "#jazz/billingTransaction.ts";
import type { app, SynzaPlanFeature, SynzaPlanVersion } from "#jazz/bindings/jazz.generated.ts";

import type { Plan } from "./declarations.ts";
import { findVersion, sameBillingChoice } from "./versions.ts";
import type { BillingChoice, Catalog, CatalogEntry } from "./versions.ts";

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const selectOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: CatalogTables,
  { entries }: Catalog,
  planId: string,
  mappings: AcceptedMappings,
  choice?: BillingChoice,
): Effect.fn.Return<Option.Option<Offer>, JazzError | MappingConflict> {
  const entry = entries.find(({ plan }) => plan.id === planId);
  if (!entry) return Option.none();
  const { prices } = entry.plan;
  if (!prices)
    return choice ? Option.none() : Option.fromNullishOr(yield* selectFreeOffer(tx, tables, entry));
  const requested = choice ?? (prices.length === 1 ? prices[0] : undefined);
  if (!requested || !prices.some((price) => sameBillingChoice(price, requested)))
    return Option.none();
  const terms = yield* selectPaidTerms(tx, tables, entry, requested, mappings);
  if (!terms) return Option.none();
  return Option.some(yield* loadOffer(tx, tables, entry.plan, terms.version, [terms.mapping]));
});

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const selectPaidTerms = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: CatalogTables,
  entry: CatalogEntry,
  requested: BillingChoice,
  mappings: AcceptedMappings,
) {
  const { prices } = entry.plan;
  if (!prices) return;
  const version = yield* findVersion(tx, tables, entry);
  if (Option.isNone(version)) return;
  const accepted = yield* acceptedMappings(tx, version.value.id, prices, mappings);
  const mapping = accepted.find((row) => sameBillingChoice(row, requested));
  if (mapping) return { version: version.value, mapping };
});

// @lat: [[catalog#Choose default Plans]]
export const selectFreeDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  { entries }: Catalog,
  explicit?: Offer,
) {
  const offers: Offer[] = explicit ? [explicit] : [];
  for (const entry of entries) {
    if (!entry.plan.default || (explicit && entry.plan.group === explicit.plan.group)) continue;
    const offer = yield* selectFreeOffer(tx, tables, entry);
    if (offer) offers.push(offer);
  }
  return offers;
});

export const selectFreeOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: CatalogTables,
  entry: CatalogEntry,
) {
  if (entry.plan.prices) return;
  const version = yield* findVersion(tx, tables, entry);
  if (Option.isSome(version)) return yield* loadOffer(tx, tables, entry.plan, version.value, []);
});

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
function loadOffer(
  tx: BillingReads,
  tables: CatalogTables,
  plan: Plan,
  planVersion: SynzaPlanVersion,
  mappings: readonly PriceMapping[],
) {
  return Effect.map(
    tx.all(tables.synza_plan_feature.where({ planVersionId: planVersion.id })),
    (inclusions): Offer => ({ plan, planVersion, inclusions, mappings }),
  );
}

export const acceptedMappings = Effect.fnUntraced(function* (
  tx: BillingReads,
  planVersionId: string,
  choices: readonly BillingChoice[],
  mappings: AcceptedMappings,
) {
  const accepted = yield* mappings(tx, planVersionId);
  const conflict = mappingConflict(planVersionId, choices, accepted);
  if (conflict) return yield* conflict;
  return accepted;
});

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export function missingChoices<A extends BillingChoice>(
  planVersionId: string,
  choices: readonly A[],
  accepted: readonly BillingChoice[],
): Result.Result<A[], MappingConflict> {
  const conflict = mappingConflict(planVersionId, choices, accepted);
  if (conflict) return Result.fail(conflict);
  return Result.succeed(
    choices.filter((choice) => !accepted.some((mapping) => sameBillingChoice(choice, mapping))),
  );
}

function mappingConflict(
  planVersionId: string,
  choices: readonly BillingChoice[],
  accepted: readonly BillingChoice[],
) {
  for (const cycle of accepted) {
    if (!choices.some((choice) => sameBillingChoice(choice, cycle)))
      return new MappingConflict({
        planVersionId,
        field: `billing cycle ${cycle.interval === "once" ? "once" : `${cycle.interval}/${cycle.intervalCount}`}`,
      });
  }
}

type CatalogTables = Pick<typeof app, "synza_plan_version" | "synza_plan_feature">;

export class MappingConflict extends Data.TaggedError("MappingConflict")<{
  planVersionId: string;
  field: string;
}> {
  override get message() {
    return `Plan version "${this.planVersionId}": conflicting ${this.field}. Verify the accepted mapping against the retained billing choices before retrying.`;
  }
}

export type PriceMapping = BillingChoice & { readonly priceId: string };
export type AcceptedMappings = (
  tx: BillingReads,
  planVersionId: string,
) => Effect.Effect<readonly PriceMapping[], JazzError | MappingConflict>;

export interface Offer {
  readonly mappings: readonly PriceMapping[];
  readonly planVersion: SynzaPlanVersion;
  readonly inclusions: readonly SynzaPlanFeature[];
  readonly plan: Plan;
}
