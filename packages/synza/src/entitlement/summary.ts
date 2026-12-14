import { Data, Effect, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { isPriceList } from "#catalog/declarations.ts";
import type {
  app,
  SynzaEntitlement,
  SynzaFeature,
  SynzaPlanFeature,
  SynzaPlanFeatureResetInterval,
  SynzaPlanVersion,
  SynzaPurchase,
  SynzaSubscription,
} from "#jazz/bindings/jazz.generated.ts";

import { currentPeriod } from "./period.ts";

export type EntitlementSummary =
  | { readonly featureId: string; readonly kind: "boolean" }
  | {
      readonly featureId: string;
      readonly kind: "metered";
      readonly limit: bigint;
      readonly remaining: bigint;
    }
  | {
      readonly featureId: string;
      readonly kind: "metered";
      readonly limit: bigint;
      readonly remaining: bigint;
      readonly resetInterval: SynzaPlanFeatureResetInterval;
      readonly resetAt: Date;
    };

class InvalidEntitlementSource extends Data.TaggedError("InvalidEntitlementSource")<{
  entitlementId: string;
}> {}
class InvalidEntitlementAccounting extends Data.TaggedError("InvalidEntitlementAccounting")<{
  entitlementId: string;
}> {}

type Allocation = SynzaEntitlement & { readonly purchase: SynzaPurchase | null };
type Inclusion = SynzaPlanFeature & {
  readonly feature: SynzaFeature | null;
  readonly planVersion: SynzaPlanVersion | null;
};

// @lat: [[entitlement#Check Feature access]]
function outsideAssignment(row: SynzaSubscription, now: Date) {
  return (
    row.phase !== "accepted" ||
    (row.accessEndsAt !== null && row.accessEndsAt <= now) ||
    (row.endedAt !== null && row.endedAt <= now)
  );
}

// @lat: [[allowance#Stored period marker]]
function summarize(
  allocation: SynzaEntitlement,
  feature: SynzaFeature,
  inclusion: SynzaPlanFeature,
  activatedAt: Date | null,
  now: Date,
) {
  return Result.gen(function* () {
    const invalid = () =>
      Result.fail(new InvalidEntitlementAccounting({ entitlementId: allocation.id }));
    const { featureId, kind } = feature;
    const { limit, balance, nextResetAt } = allocation;
    const { resetInterval } = inclusion;
    if (kind === "boolean") {
      if (
        feature.unit !== null ||
        inclusion.limit !== null ||
        resetInterval !== null ||
        limit !== null ||
        balance !== null ||
        nextResetAt !== null
      )
        return yield* invalid();
      return { featureId, kind } as const;
    }
    if (
      !feature.unit?.trim() ||
      limit === null ||
      limit !== inclusion.limit ||
      limit <= 0n ||
      limit > Number.MAX_SAFE_INTEGER ||
      balance === null ||
      balance < 0n ||
      balance > limit
    )
      return yield* invalid();
    if (activatedAt === null) {
      if (resetInterval !== null || nextResetAt !== null) return yield* invalid();
      return { featureId, kind, limit, remaining: balance } as const;
    }
    if (resetInterval === null || nextResetAt === null) return yield* invalid();
    const { resetAt, resetDue } = yield* currentPeriod(
      activatedAt,
      resetInterval,
      nextResetAt,
      now,
    );
    return {
      featureId,
      kind,
      limit,
      remaining: resetDue ? limit : balance,
      resetInterval,
      resetAt,
    } as const;
  });
}

// @lat: [[customer#Customer summaries]]
function project(
  allocations: readonly Allocation[],
  subscriptions: readonly SynzaSubscription[],
  inclusions: readonly Inclusion[],
  now: Date,
) {
  return Result.gen(function* () {
    const summaries: EntitlementSummary[] = [];
    const seen = new Set<string>();
    for (const allocation of allocations) {
      const {
        id: entitlementId,
        customerId,
        subscriptionId,
        purchaseId,
        purchase,
        featureId,
      } = allocation;
      const invalid = () => Result.fail(new InvalidEntitlementSource({ entitlementId }));
      if ((subscriptionId === null) === (purchaseId === null)) return yield* invalid();
      const assignment = subscriptions.find((row) => row.id === subscriptionId);
      const source = assignment ?? purchase;
      if (!source || source.customerId !== customerId) return yield* invalid();
      const key = `${assignment ? "subscription" : "purchase"}:${source.id}:${featureId}`;
      if (seen.has(key)) return yield* invalid();
      seen.add(key);
      if (assignment) {
        if (outsideAssignment(assignment, now)) continue;
        if (assignment.activatedAt === null || assignment.eligibility === null)
          return yield* invalid();
        if (assignment.activatedAt > now || assignment.eligibility === "ineligible") continue;
      } else {
        if (!purchase || purchase.acceptedAt === null) return yield* invalid();
        if (purchase.acceptedAt > now) continue;
      }
      const matches = inclusions.filter(
        (row) => row.planVersionId === source.planVersionId && row.featureId === featureId,
      );
      const [inclusion] = matches;
      if (matches.length !== 1 || !inclusion.feature || !inclusion.planVersion)
        return yield* invalid();
      const { prices } = inclusion.planVersion;
      if (purchase) {
        if (!isPriceList(prices) || prices.length !== 1 || prices[0].interval !== "once")
          return yield* invalid();
      } else if (
        prices !== null &&
        (!isPriceList(prices) ||
          !prices.length ||
          prices.some((price) => price.interval === "once"))
      ) {
        return yield* invalid();
      }
      const summary = yield* summarize(
        allocation,
        inclusion.feature,
        inclusion,
        assignment?.activatedAt ?? null,
        now,
      );
      summaries.push(summary);
    }
    return summaries;
  });
}

export const entitlementSummaries = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_entitlement" | "synza_plan_feature">,
  customerId: string,
  subscriptions: readonly SynzaSubscription[],
  now: Date,
) {
  const allocations = yield* tx.all(
    tables.synza_entitlement.where({ customerId }).include({ purchase: true }),
  );
  if (!allocations.length) return [];
  const versions = new Set(subscriptions.map((row) => row.planVersionId));
  for (const { purchase } of allocations) {
    if (purchase) versions.add(purchase.planVersionId);
  }
  const inclusions = yield* tx.all(
    tables.synza_plan_feature
      .where({ planVersionId: { in: [...versions] } })
      .include({ feature: true, planVersion: true }),
  );
  return yield* Effect.fromResult(project(allocations, subscriptions, inclusions, now));
});
