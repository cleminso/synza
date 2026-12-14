import { Array, Data, Effect, Option, Result } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import type {
  app,
  SynzaPlanVersion,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { decodePlansEffect, type InvalidCatalog, type Plan } from "./declarations.ts";
import { type BillingChoice, compareVersion, sameBillingChoice } from "./versions.ts";

type CatalogTables = Pick<typeof app, "synza_plan_version" | "synza_plan_feature">;

export class MappingConflict extends Data.TaggedError("MappingConflict")<{
  planVersionId: string;
  field: string;
}> {
  override get message() {
    return `Plan version "${this.planVersionId}": conflicting ${this.field}. Verify the accepted mapping against the retained billing choices before retrying.`;
  }
}

export type AcceptedMappings = (
  tx: JazzTransaction,
  planVersionId: string,
) => Effect.Effect<readonly BillingChoice[], JazzError | MappingConflict>;

class ReadinessUnavailable extends Data.TaggedError("ReadinessUnavailable")<{
  planVersionId: string;
}> {}

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export function missingChoices<A extends BillingChoice>(
  planVersionId: string,
  choices: readonly A[],
  accepted: readonly BillingChoice[],
): Result.Result<A[], MappingConflict> {
  for (const cycle of accepted) {
    if (!choices.some((choice) => sameBillingChoice(choice, cycle)))
      return Result.fail(
        new MappingConflict({
          planVersionId,
          field: `billing cycle ${cycle.interval === "once" ? "once" : `${cycle.interval}/${cycle.intervalCount}`}`,
        }),
      );
  }
  return Result.succeed(
    choices.filter((choice) => !accepted.some((mapping) => sameBillingChoice(choice, mapping))),
  );
}

export const mappingReadiness = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  planVersionId: string,
  choices: readonly BillingChoice[],
  mappings: AcceptedMappings,
) {
  const accepted = yield* mappings(tx, planVersionId);
  const missing = yield* Effect.fromResult(missingChoices(planVersionId, choices, accepted));
  return missing.length === 0;
});

interface VersionSelection {
  readonly latest: Option.Option<SynzaPlanVersion>;
  readonly latestMatches: boolean;
  readonly offer: Option.Option<Offer>;
}

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const selectVersion = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: CatalogTables,
  plan: Plan,
  currency: Currency,
  isReady: (planVersionId: string) => Effect.Effect<boolean, E>,
): Effect.fn.Return<VersionSelection, JazzError | E> {
  const versions = yield* tx.all(
    tables.synza_plan_version.where({ planId: plan.id }).orderBy("version", "desc"),
  );
  const latest = Array.head(versions);
  let latestMatches = false;
  for (const [index, version] of versions.entries()) {
    const comparison = yield* compareVersion(tx, tables, plan, currency, version);
    if (comparison !== "match") continue;
    if (index === 0) latestMatches = true;

    const ready = yield* isReady(version.id);
    if (!ready) continue;

    return {
      latest,
      latestMatches,
      offer: Option.some({
        planVersionId: version.id,
        version: version.version,
        plan,
        priceCurrency: version.priceCurrency,
      }),
    };
  }
  return { latest, latestMatches, offer: Option.none() };
});

interface Offer {
  readonly planVersionId: string;
  readonly version: bigint;
  readonly plan: Plan;
  readonly priceCurrency: Currency | null;
}

type Selection<E> = Effect.Effect<Option.Option<Offer>, InvalidCatalog | JazzError | E>;

type OfferQuery = [
  tx: JazzTransaction,
  tables: CatalogTables,
  declarations: readonly Plan[],
  currency: Currency,
  planId: string,
];

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export function selectOffer(
  ...args: [...OfferQuery, mappings: AcceptedMappings]
): Selection<MappingConflict>;
export function selectOffer(
  ...args: [...OfferQuery, mappings?: undefined]
): Selection<ReadinessUnavailable>;
export function selectOffer(
  ...args: [...OfferQuery, mappings?: AcceptedMappings]
): Selection<MappingConflict | ReadinessUnavailable>;
export function selectOffer(
  ...[tx, tables, declarations, currency, planId, mappings]: [
    ...OfferQuery,
    mappings?: AcceptedMappings,
  ]
) {
  return Effect.gen(function* () {
    const plans = yield* decodePlansEffect(declarations);
    const found = Array.findFirst(plans, (item) => item.id === planId);
    if (Option.isNone(found)) return Option.none<Offer>();
    const { prices } = found.value;
    const isReady = Effect.fnUntraced(function* (planVersionId: string) {
      if (!prices) return true;
      if (!mappings) return yield* new ReadinessUnavailable({ planVersionId });
      return yield* mappingReadiness(tx, planVersionId, prices, mappings);
    });
    const { offer } = yield* selectVersion(tx, tables, found.value, currency, isReady);
    return offer;
  });
}

// @lat: [[catalog#Choose default Plans]]
export const selectFreeDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  declarations: readonly Plan[],
  currency: Currency,
) {
  const plans = yield* decodePlansEffect(declarations);
  const defaults = plans.filter((plan) => plan.default && !plan.prices);
  const offers = yield* Effect.forEach(defaults, (plan) =>
    selectVersion(tx, tables, plan, currency, () => Effect.succeed(true)),
  );
  return Array.getSomes(offers.map(({ offer }) => offer));
});
