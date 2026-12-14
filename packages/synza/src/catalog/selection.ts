import { Array, Data, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type {
  app,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { decodePlansEffect, type Plan } from "./declarations.ts";
import { findConflictingInclusion, loadVersionInclusions, matchesVersion } from "./versions.ts";

type CatalogTables = Pick<typeof app, "synza_plan_version" | "synza_plan_feature">;
type BillingChoice =
  | { readonly interval: "once"; readonly intervalCount?: never }
  | { readonly interval: "month" | "year"; readonly intervalCount: number };

// Supply a fresh snapshot per transaction attempt. An empty list means no accepted
// mappings for that version. A missing key means its evidence is unavailable.
type AcceptedMappings = ReadonlyMap<string, readonly BillingChoice[]>;

class ReadinessUnavailable extends Data.TaggedError("ReadinessUnavailable")<{
  planVersionId: string;
}> {}

// @lat: [[catalog#Purchase selection]]
function coversAllChoices(choices: readonly BillingChoice[], accepted: readonly BillingChoice[]) {
  return choices.every((choice) =>
    accepted.some(
      (mapping) =>
        mapping.interval === choice.interval && mapping.intervalCount === choice.intervalCount,
    ),
  );
}

// @lat: [[catalog#Purchase selection]]
const selectVersion = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  plan: Plan,
  currency: Currency,
  mappings?: AcceptedMappings,
) {
  const versions = yield* tx.all(
    tables.synza_plan_version.where({ planId: plan.id }).orderBy("version", "desc"),
  );
  for (const version of versions) {
    const inclusions = yield* loadVersionInclusions(tx, tables, version.id);

    if (!matchesVersion(plan, currency, { ...version, inclusions })) continue;
    if (Option.isSome(findConflictingInclusion(plan, inclusions))) continue;

    if (plan.prices) {
      const accepted = mappings?.get(version.id);
      if (accepted === undefined) {
        return yield* new ReadinessUnavailable({ planVersionId: version.id });
      }
      if (!coversAllChoices(plan.prices, accepted)) continue;
    }

    return Option.some({
      planVersionId: version.id,
      version: version.version,
      plan,
      priceCurrency: version.priceCurrency,
    });
  }
  return Option.none();
});

// @lat: [[catalog#Purchase selection]]
export const selectOffer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CatalogTables,
  declarations: readonly Plan[],
  currency: Currency,
  planId: string,
  mappings?: AcceptedMappings,
) {
  const plans = yield* decodePlansEffect(declarations);
  const plan = plans.find((item) => item.id === planId);
  if (!plan) return Option.none();
  return yield* selectVersion(tx, tables, plan, currency, mappings);
});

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
    selectVersion(tx, tables, plan, currency),
  );
  return Array.getSomes(offers);
});
