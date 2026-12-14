import { Array } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type {
  app,
  SynzaFeature,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

import { isPriceList, type Inclusion, type Plan } from "./declarations.ts";

export function loadVersionInclusions(
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_plan_feature">,
  planVersionId: string,
) {
  return tx.all(tables.synza_plan_feature.where({ planVersionId }).include({ feature: true }));
}

// @lat: [[catalog#Define Features]]
export function conflictsWithFeature(item: Inclusion, feature: SynzaFeature) {
  return feature.kind !== item.kind || feature.unit !== (item.unit ?? null);
}

// @lat: [[catalog#Define Features]]
export function findConflictingInclusion(
  plan: Plan,
  inclusions: readonly { readonly feature: SynzaFeature | null }[],
) {
  return Array.findFirst(plan.includes, (item) => {
    const feature = inclusions.find((row) => row.feature?.featureId === item.id)?.feature;
    return !!feature && conflictsWithFeature(item, feature);
  });
}

// @lat: [[catalog#Publish and update Plans#Plan versions]]
export function matchesVersion(
  plan: Plan,
  currency: Currency,
  retained: {
    readonly groupId: string | null;
    readonly isDefault: boolean;
    readonly prices: unknown;
    readonly priceCurrency: string | null;
    readonly inclusions: readonly {
      readonly feature: { readonly featureId: string } | null;
      readonly limit: bigint | null;
      readonly resetInterval: string | null;
    }[];
  },
) {
  if (retained.groupId !== (plan.group ?? null) || retained.isDefault !== (plan.default ?? false)) {
    return false;
  }
  const { prices, inclusions } = retained;
  if (plan.prices) {
    if (
      retained.priceCurrency !== currency ||
      !isPriceList(prices) ||
      prices.length !== plan.prices.length
    ) {
      return false;
    }
    for (const choice of plan.prices) {
      if (
        !prices.some(
          (price) =>
            choice.interval === price.interval &&
            choice.intervalCount === price.intervalCount &&
            choice.amountCents === price.amountCents,
        )
      )
        return false;
    }
  } else if (prices !== null || retained.priceCurrency !== null) return false;

  return (
    inclusions.length === plan.includes.length &&
    plan.includes.every((item) =>
      inclusions.some(
        (row) =>
          row.feature?.featureId === item.id &&
          row.limit === (item.kind === "metered" ? BigInt(item.limit) : null) &&
          row.resetInterval === (item.reset ?? null),
      ),
    )
  );
}
