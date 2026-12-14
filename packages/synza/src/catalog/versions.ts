import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type {
  app,
  SynzaFeature,
  SynzaPlanVersion,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { isPriceList, type Inclusion, type Plan } from "./declarations.ts";

export type BillingChoice =
  | { readonly interval: "once"; readonly intervalCount?: never }
  | { readonly interval: "month" | "year"; readonly intervalCount: number };

export function sameBillingChoice(a: BillingChoice, b: BillingChoice) {
  return a.interval === b.interval && a.intervalCount === b.intervalCount;
}

// @lat: [[catalog#Define Features]]
export function conflictsWithFeature(
  item: Inclusion,
  feature: Pick<SynzaFeature, "kind" | "unit">,
) {
  return feature.kind !== item.kind || feature.unit !== (item.unit ?? null);
}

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
): "match" | "different" | { readonly conflictingFeatureId: string } {
  if (inclusions.length !== plan.includes.length) return "different";
  for (const item of plan.includes) {
    const row = inclusions.find((row) => row.feature?.featureId === item.id);
    if (!row?.feature) return "different";
    if (conflictsWithFeature(item, row.feature)) return { conflictingFeatureId: item.id };
    if (
      row.limit !== (item.kind === "metered" ? BigInt(item.limit) : null) ||
      row.resetInterval !== (item.reset ?? null)
    )
      return "different";
  }
  return "match";
}

// @lat: [[catalog#Publish and update Plans#Plan versions]]
export const compareVersion = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_plan_feature">,
  plan: Plan,
  currency: Currency,
  version: SynzaPlanVersion,
) {
  if (!matchesPlanTerms(plan, currency, version)) return "different" as const;
  const inclusions = yield* tx.all(
    tables.synza_plan_feature.where({ planVersionId: version.id }).include({ feature: true }),
  );
  return compareInclusions(plan, inclusions);
});
