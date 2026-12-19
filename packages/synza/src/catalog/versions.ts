/* Compare retained Plan versions with declared terms and billing choices. */
import { Effect } from "effect";

import type { BillingReads } from "#jazz/billingTransaction.ts";
import type {
  app,
  SynzaFeature,
  SynzaPlanVersion,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { compareFeature, isPriceList } from "./declarations.ts";
import type { FeatureConflict, Plan } from "./declarations.ts";

// @lat: [[catalog#Publish and update Plans#Plan versions]]
export const compareVersion = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: VersionTables,
  plan: Plan,
  currency: Currency,
  version: SynzaPlanVersion,
) {
  if (!matchesPlanTerms(plan, currency, version))
    return { comparison: "different" as const, inclusions: [] };
  const inclusions = yield* tx.all(
    tables.synza_plan_feature.where({ planVersionId: version.id }).include({ feature: true }),
  );
  return { comparison: compareInclusions(plan, inclusions), inclusions };
});

// @lat: [[catalog#Publish and update Plans#Plan versions]]
export function matchesPlanTerms(
  plan: Plan,
  currency: Currency,
  retained: {
    readonly groupId: string | null;
    readonly isDefault: boolean;
    readonly prices: unknown;
    readonly priceCurrency: string | null;
  },
) {
  if (retained.groupId !== (plan.group ?? null) || retained.isDefault !== (plan.default ?? false)) {
    return false;
  }
  const { prices, priceCurrency } = retained;
  if (!plan.prices) return prices === null && priceCurrency === null;
  if (priceCurrency !== currency || !isPriceList(prices) || prices.length !== plan.prices.length) {
    return false;
  }
  return plan.prices.every((choice) =>
    prices.some(
      (price) => sameBillingChoice(choice, price) && choice.amountCents === price.amountCents,
    ),
  );
}

// @lat: [[catalog#Define Features]]
export function compareInclusions(
  plan: Plan,
  inclusions: readonly {
    readonly feature: Pick<SynzaFeature, "featureId" | "kind" | "unit"> | null;
    readonly limit: bigint | null;
    readonly resetInterval: string | null;
  }[],
): "match" | "different" | FeatureConflict {
  if (inclusions.length !== plan.includes.length) return "different";
  for (const item of plan.includes) {
    const row = inclusions.find((row) => row.feature?.featureId === item.id);
    if (!row?.feature) return "different";
    const comparison = compareFeature(item, row.feature, plan.id);
    if (comparison !== "match") return comparison;
    if (
      row.limit !== (item.kind === "metered" ? BigInt(item.limit) : null) ||
      row.resetInterval !== (item.reset ?? null)
    )
      return "different";
  }
  return "match";
}

export function sameBillingChoice(a: BillingChoice, b: BillingChoice) {
  return a.interval === b.interval && a.intervalCount === b.intervalCount;
}

export type BillingChoice =
  | { readonly interval: "once"; readonly intervalCount?: never }
  | { readonly interval: "month" | "year"; readonly intervalCount: number };

type VersionTables = Pick<typeof app, "synza_plan_feature">;
