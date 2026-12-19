/* Select retained offers that match the host's terms and accepted mappings. */
import { Array, Data, Effect, Option, Result } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import type { BillingReads } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaPlanFeature,
  SynzaPlanVersion,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import type { Plan } from "./declarations.ts";
import { compareVersion, sameBillingChoice } from "./versions.ts";
import type { BillingChoice } from "./versions.ts";

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const selectOffer = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: CatalogTables,
  plans: readonly Plan[],
  currency: Currency,
  planId: string,
  mappings: AcceptedMappings,
) {
  const found = Array.findFirst(plans, (item) => item.id === planId);
  if (Option.isNone(found)) return Option.none<Offer>();
  const { prices } = found.value;
  const { offer } = yield* selectVersion(tx, tables, found.value, currency, (id) =>
    prices ? readyMappings(tx, id, prices, mappings) : Effect.succeed([]),
  );
  return offer;
});

// @lat: [[catalog#Choose default Plans]]
export const selectFreeDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  plans: readonly Plan[],
  currency: Currency,
) {
  const defaults = plans.filter((plan) => plan.default && !plan.prices);
  const offers = yield* Effect.forEach(defaults, (plan) =>
    selectVersion(tx, tables, plan, currency, () => Effect.succeed([])),
  );
  return Array.getSomes(offers.map(({ offer }) => offer));
});

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
export const selectVersion = Effect.fnUntraced(function* <E>(
  tx: BillingReads,
  tables: CatalogTables,
  plan: Plan,
  currency: Currency,
  readMappings: (planVersionId: string) => Effect.Effect<readonly PriceMapping[] | undefined, E>,
): Effect.fn.Return<VersionSelection, JazzError | E> {
  const versions = yield* tx.all(
    tables.synza_plan_version.where({ planId: plan.id }).orderBy("version", "desc"),
  );
  const latest = Array.head(versions);
  let latestMatches = false;
  for (const [index, version] of versions.entries()) {
    const { comparison, inclusions } = yield* compareVersion(tx, tables, plan, currency, version);
    if (comparison !== "match") continue;
    if (index === 0) latestMatches = true;

    const mappings = yield* readMappings(version.id);
    if (!mappings) continue;

    return {
      latest,
      latestMatches,
      offer: Option.some({ plan, planVersion: version, inclusions, mappings }),
    };
  }
  return { latest, latestMatches, offer: Option.none() };
});

export const readyMappings = Effect.fnUntraced(function* (
  tx: BillingReads,
  planVersionId: string,
  choices: readonly BillingChoice[],
  mappings: AcceptedMappings,
) {
  const accepted = yield* mappings(tx, planVersionId);
  const missing = yield* Effect.fromResult(missingChoices(planVersionId, choices, accepted));
  return missing.length === 0 ? accepted : undefined;
});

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

interface VersionSelection {
  readonly latest: Option.Option<SynzaPlanVersion>;
  readonly latestMatches: boolean;
  readonly offer: Option.Option<Offer>;
}

interface Offer {
  readonly mappings: readonly PriceMapping[];
  readonly planVersion: SynzaPlanVersion;
  readonly inclusions: readonly SynzaPlanFeature[];
  readonly plan: Plan;
}
