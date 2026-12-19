/* Resolve eligible allocations and summarize balances without consuming them. */
import { Data, Effect, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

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

import { currentPeriod, InvalidAllowancePeriod } from "./period.ts";

// @lat: [[customer#Customer summaries]]
export const entitlementSummaries = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AllocationTables,
  customerId: string,
  subscriptions: readonly SynzaSubscription[],
  now: Date,
) {
  const grants = yield* tx.all(
    tables.synza_entitlement.where({ customerId }).include({ purchase: true }),
  );
  const assignments = new Map(subscriptions.map((row) => [row.id, row]));
  const allocations = grants.map((row) => ({
    ...row,
    subscription: row.subscriptionId === null ? null : assignments.get(row.subscriptionId),
  }));
  const rows = yield* effectiveAllocations(tx, tables, allocations, now);
  return rows.map((row): EntitlementSummary => {
    const { id: _id, start: _start, ...summary } = row;
    return summary;
  });
});

// @lat: [[allowance#Atomic acceptance]]
export const effectiveAllocations = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AllocationTables,
  allocations: readonly Allocation[],
  now: Date,
  feature?: SynzaFeature,
) {
  if (!allocations.length) return [];
  const versions = new Set<string>();
  for (const { subscription, purchase } of allocations) {
    const source = subscription ?? purchase;
    if (source) versions.add(source.planVersionId);
  }
  const query = tables.synza_plan_feature.where({ planVersionId: { in: [...versions] } });
  const inclusions = feature
    ? (yield* tx.all(query.where({ featureId: feature.id }).include({ planVersion: true }))).map(
        (row) => ({ ...row, feature }),
      )
    : yield* tx.all(query.include({ feature: true, planVersion: true }));
  return yield* Effect.fromResult(resolveAllocations(allocations, inclusions, now));
});

// @lat: [[entitlement#Check Feature access]]
function resolveAllocations(
  allocations: readonly Allocation[],
  inclusions: readonly Inclusion[],
  now: Date,
) {
  return Result.gen(function* () {
    const effective: EffectiveAllocation[] = [];
    const seen = new Set<string>();
    const termsByFeature = new Map<string, Inclusion | null>();
    for (const inclusion of inclusions) {
      const key = `${inclusion.planVersionId}:${inclusion.featureId}`;
      termsByFeature.set(key, termsByFeature.has(key) ? null : inclusion);
    }
    for (const allocation of allocations) {
      const {
        id: entitlementId,
        customerId,
        subscriptionId,
        subscription,
        purchaseId,
        purchase,
        featureId,
      } = allocation;
      const invalid = (field: SourceField, message: string) =>
        Result.fail(new InvalidEntitlementSource({ entitlementId, field, message }));
      if ((subscriptionId === null) === (purchaseId === null))
        return yield* invalid(
          "subscriptionId/purchaseId",
          "Restore exactly one source: a Subscription or a Purchase.",
        );
      const source = subscription ?? purchase;
      if (!source)
        return yield* invalid(
          subscriptionId === null ? "purchaseId" : "subscriptionId",
          "Restore the referenced source.",
        );
      if (source.customerId !== customerId)
        return yield* invalid("customerId", "Restore the source link for the same Customer.");
      const isAssignment = "phase" in source;
      const key = `${isAssignment ? "subscription" : "purchase"}:${source.id}:${featureId}`;
      if (seen.has(key))
        return yield* invalid(
          "featureId",
          "Reconcile duplicates to keep one allocation per source and Feature.",
        );
      seen.add(key);
      const inclusion = termsByFeature.get(`${source.planVersionId}:${featureId}`);
      if (!inclusion)
        return yield* invalid(
          "featureId",
          "Restore exactly one inclusion for this Feature in the source Plan version.",
        );
      if (!inclusion.feature) return yield* invalid("featureId", "Restore the referenced Feature.");
      if (!inclusion.planVersion)
        return yield* invalid("planVersionId", "Restore the referenced Plan version.");
      if (!(yield* eligible(source, entitlementId, now))) continue;
      const terms = yield* evaluate(
        allocation,
        inclusion.feature,
        isAssignment || inclusion.limit === null
          ? inclusion
          : { ...inclusion, limit: inclusion.limit * source.quantity },
        isAssignment ? source.activatedAt : null,
        now,
      );
      effective.push({ id: entitlementId, ...terms });
    }
    return effective;
  });
}

// @lat: [[allowance#Atomic acceptance]]
function eligible(source: SynzaSubscription | SynzaPurchase, entitlementId: string, now: Date) {
  const invalid = (field: SourceField, message: string) =>
    Result.fail(new InvalidEntitlementSource({ entitlementId, field, message }));
  if (!("phase" in source)) {
    if (source.acceptedAt === null)
      return invalid("acceptedAt", "Restore the recorded Purchase acceptance date.");
    return Result.succeed(source.acceptedAt <= now);
  }
  if (outsideAssignment(source, now)) return Result.succeed(false);
  if (source.activatedAt === null)
    return invalid("activatedAt", "Restore the accepted Subscription activation date.");
  if (source.eligibility === null)
    return invalid("eligibility", "Restore the recorded Subscription eligibility.");
  return Result.succeed(source.activatedAt <= now && source.eligibility === "eligible");
}

// @lat: [[allowance#Stored period marker]]
function evaluate(
  allocation: SynzaEntitlement,
  feature: SynzaFeature,
  inclusion: SynzaPlanFeature,
  activatedAt: Date | null,
  now: Date,
) {
  return Result.gen(function* () {
    const invalid = (field: AccountingField, message: string) =>
      Result.fail(
        new InvalidEntitlementAccounting({ entitlementId: allocation.id, field, message }),
      );
    const { featureId, kind } = feature;
    const { limit, balance, nextResetAt } = allocation;
    const { resetInterval } = inclusion;
    if (kind === "boolean") {
      const message = "Restore null for this Boolean Feature field.";
      if (inclusion.limit !== null) return yield* invalid("inclusion.limit", message);
      if (resetInterval !== null) return yield* invalid("resetInterval", message);
      if (limit !== null) return yield* invalid("limit", message);
      if (balance !== null) return yield* invalid("balance", message);
      if (nextResetAt !== null) return yield* invalid("nextResetAt", message);
      return { featureId, kind } as const;
    }
    if (
      limit === null ||
      limit !== inclusion.limit ||
      limit <= 0n ||
      limit > Number.MAX_SAFE_INTEGER
    )
      return yield* invalid(
        "limit",
        "Restore the Plan inclusion limit as a positive safe integer.",
      );
    if (balance === null || balance < 0n || balance > limit)
      return yield* invalid(
        "balance",
        "Restore the recorded balance between zero and the limit, inclusive.",
      );
    if (activatedAt === null) {
      if (resetInterval !== null)
        return yield* invalid("resetInterval", "Restore null for a Purchase.");
      if (nextResetAt !== null)
        return yield* invalid("nextResetAt", "Restore null for a Purchase.");
      return { featureId, kind, limit, remaining: balance } as const;
    }
    if (resetInterval === null)
      return yield* invalid("resetInterval", "Restore the Plan inclusion reset interval.");
    if (nextResetAt === null)
      return yield* invalid("nextResetAt", "Restore the recorded next reset boundary.");
    const { start, resetAt, resetDue } = yield* Result.mapError(
      currentPeriod(activatedAt, resetInterval, nextResetAt, now),
      ({ field, message }) =>
        new InvalidAllowancePeriod({ entitlementId: allocation.id, field, message }),
    );
    return {
      featureId,
      kind,
      limit,
      remaining: resetDue ? limit : balance,
      resetInterval,
      resetAt,
      start,
    } as const;
  });
}

// @lat: [[entitlement#Check Feature access]]
function outsideAssignment(row: SynzaSubscription, now: Date) {
  return (
    row.phase !== "accepted" ||
    (row.accessEndsAt !== null && row.accessEndsAt <= now) ||
    (row.endedAt !== null && row.endedAt <= now)
  );
}

interface BooleanSummary {
  readonly featureId: string;
  readonly kind: "boolean";
}

interface MeteredSummary {
  readonly featureId: string;
  readonly kind: "metered";
  readonly limit: bigint;
  readonly remaining: bigint;
}

interface RecurringSummary extends MeteredSummary {
  readonly resetInterval: SynzaPlanFeatureResetInterval;
  readonly resetAt: Date;
}

export type EntitlementSummary = BooleanSummary | MeteredSummary | RecurringSummary;

type EffectiveAllocation = { readonly id: string } & Result.Result.Success<
  ReturnType<typeof evaluate>
>;
export type MeteredAllocation = Extract<EffectiveAllocation, { kind: "metered" }>;

type SourceField =
  | "subscriptionId/purchaseId"
  | "subscriptionId"
  | "purchaseId"
  | "customerId"
  | "featureId"
  | "planVersionId"
  | "activatedAt"
  | "eligibility"
  | "acceptedAt";
type AccountingField = "inclusion.limit" | "limit" | "balance" | "resetInterval" | "nextResetAt";

class InvalidEntitlementSource extends Data.TaggedError("InvalidEntitlementSource")<{
  entitlementId: string;
  field: SourceField;
  message: string;
}> {}
class InvalidEntitlementAccounting extends Data.TaggedError("InvalidEntitlementAccounting")<{
  entitlementId: string;
  field: AccountingField;
  message: string;
}> {}

type AllocationTables = Pick<typeof app, "synza_entitlement" | "synza_plan_feature">;
type Allocation = SynzaEntitlement & {
  readonly purchase: SynzaPurchase | null;
  readonly subscription: SynzaSubscription | null | undefined;
};
type Inclusion = SynzaPlanFeature & {
  readonly feature: SynzaFeature | null;
  readonly planVersion: SynzaPlanVersion | null;
};
