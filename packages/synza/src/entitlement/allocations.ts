/* Resolve eligible allocations and summarize balances without consuming them. */
import { Data, Effect, Option, Result } from "effect";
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

import { currentPeriod } from "./period.ts";
import type { InvalidAllowancePeriod } from "./period.ts";

// @lat: [[customer#Customer summaries]]
export const entitlementSummaries = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AllocationTables,
  customerIds: string[],
  assignments: readonly Assignment[],
  now: Date,
) {
  const rows = yield* effectiveAllocations(tx, tables, customerIds, assignments, now);
  const summaries = new Map<string, EntitlementSummary[]>();
  for (const { customerId, id: _id, start: _start, ...summary } of rows) {
    const group = summaries.get(customerId);
    if (group) group.push(summary);
    else summaries.set(customerId, [summary]);
  }
  return summaries;
});

// @lat: [[allowance#Atomic acceptance]]
export const effectiveAllocations = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AllocationTables,
  customerIds: string[],
  assignments: readonly Assignment[],
  now: Date,
  feature?: SynzaFeature,
) {
  const purchases = yield* tx.all(
    tables.synza_entitlement
      .where({
        customerId: { in: customerIds },
        subscriptionId: null,
        ...(feature && { featureId: feature.id }),
      })
      .include({ purchase: true }),
  );
  const current: Allocation[] = purchases.map((row) => ({ ...row, subscription: null }));
  for (const subscription of assignments) {
    for (const grant of subscription.allocations)
      current.push({ ...grant, subscription, purchase: null });
  }
  if (!current.length) return [];
  const planVersionIds = new Set<string>();
  const featureIds = new Set<string>();
  for (const allocation of current) {
    const { subscription } = allocation;
    if (!feature) featureIds.add(allocation.featureId);
    if (subscription) planVersionIds.add(subscription.planVersionId);
  }

  let definitions: readonly SynzaFeature[];
  if (feature) definitions = [feature];
  else definitions = yield* tx.all(tables.synza_feature.where({ id: { in: [...featureIds] } }));

  let inclusions: readonly Inclusion[];
  if (planVersionIds.size) {
    inclusions = yield* tx.all(
      tables.synza_plan_feature
        .where({
          planVersionId: { in: [...planVersionIds] },
          ...(feature && { featureId: feature.id }),
        })
        .include({ planVersion: tables.synza_plan_version.select("id") }),
    );
  } else inclusions = [];
  return yield* Effect.fromResult(resolveAllocations(current, definitions, inclusions, now));
});

// @lat: [[entitlement#Check Feature access]]
function resolveAllocations(
  allocations: readonly Allocation[],
  definitions: readonly SynzaFeature[],
  inclusions: readonly Inclusion[],
  now: Date,
) {
  return Result.gen(function* () {
    const featuresById = new Map(definitions.map((feature) => [feature.id, feature]));
    const inclusionsByVersionAndFeature = new Map<string, Inclusion | null>();
    for (const inclusion of inclusions) {
      const key = `${inclusion.planVersionId}:${inclusion.featureId}`;
      inclusionsByVersionAndFeature.set(
        key,
        inclusionsByVersionAndFeature.has(key) ? null : inclusion,
      );
    }

    const effective: EffectiveAllocation[] = [];
    const seenSubscriptionFeatures = new Set<string>();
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

      const feature = featuresById.get(featureId);
      if (!feature) return yield* invalid("featureId", "Restore the referenced Feature.");

      let recurring: Option.Option<RecurringTerms>;
      if ("acceptedAt" in source) {
        if (source.acceptedAt === null)
          return yield* invalid("acceptedAt", "Restore the recorded Purchase acceptance date.");
        if (!(source.acceptedAt <= now)) continue;
        recurring = Option.none();
      } else {
        const key = `${source.id}:${featureId}`;
        if (seenSubscriptionFeatures.has(key))
          return yield* invalid(
            "featureId",
            "Reconcile duplicates to keep one allocation per source and Feature.",
          );
        seenSubscriptionFeatures.add(key);

        const inclusion = inclusionsByVersionAndFeature.get(`${source.planVersionId}:${featureId}`);
        recurring = yield* subscriptionTerms(entitlementId, source, inclusion, now);
        if (Option.isNone(recurring)) continue;
      }

      const terms = yield* evaluate(allocation, feature, recurring, now);
      effective.push({ customerId, id: entitlementId, ...terms });
    }
    return effective;
  });
}

// @lat: [[entitlement#Check Feature access]]
function subscriptionTerms(
  entitlementId: string,
  source: SynzaSubscription,
  inclusion: Inclusion | null | undefined,
  now: Date,
): Result.Result<Option.Option<RecurringTerms>, InvalidEntitlementSource> {
  const invalid = (field: SourceField, message: string) =>
    Result.fail(new InvalidEntitlementSource({ entitlementId, field, message }));
  if (!inclusion)
    return invalid(
      "featureId",
      "Restore exactly one inclusion for this Feature in the source Plan version.",
    );
  if (!inclusion.planVersion)
    return invalid("planVersionId", "Restore the referenced Plan version.");

  const { phase, accessEndsAt, activatedAt, eligibility } = source;
  if (phase !== "accepted" || (accessEndsAt !== null && accessEndsAt <= now))
    return Result.succeed(Option.none());
  if (activatedAt === null)
    return invalid("activatedAt", "Restore the accepted Subscription activation date.");
  if (eligibility === null)
    return invalid("eligibility", "Restore the recorded Subscription eligibility.");
  if (!(activatedAt <= now) || eligibility !== "eligible") return Result.succeed(Option.none());
  return Result.succeed(Option.some({ inclusion, activatedAt }));
}

// @lat: [[allowance#Stored period marker]]
function evaluate(
  allocation: SynzaEntitlement,
  feature: SynzaFeature,
  subscription: Option.Option<RecurringTerms>,
  now: Date,
): Result.Result<AllocationTerms, InvalidEntitlementAccounting | InvalidAllowancePeriod> {
  const invalid = (field: AccountingField, message: string) =>
    Result.fail(new InvalidEntitlementAccounting({ entitlementId: allocation.id, field, message }));
  const { featureId, kind } = feature;
  const { limit, balance, nextResetAt } = allocation;
  const recurring = Option.getOrUndefined(subscription);
  const resetInterval = recurring?.inclusion.resetInterval ?? null;
  if (kind === "boolean") {
    const message = "Restore null for this Boolean Feature field.";
    if (recurring && recurring.inclusion.limit !== null) return invalid("inclusion.limit", message);
    if (resetInterval !== null) return invalid("resetInterval", message);
    if (limit !== null) return invalid("limit", message);
    if (balance !== null) return invalid("balance", message);
    if (nextResetAt !== null) return invalid("nextResetAt", message);
    return Result.succeed({ featureId, kind });
  }
  if (
    limit === null ||
    (recurring && limit !== recurring.inclusion.limit) ||
    limit <= 0n ||
    limit > Number.MAX_SAFE_INTEGER
  )
    return invalid("limit", "Restore the granted limit as a positive safe integer.");
  if (balance === null || balance < 0n || balance > limit)
    return invalid(
      "balance",
      "Restore the recorded balance between zero and the limit, inclusive.",
    );
  if (!recurring) {
    if (nextResetAt !== null) return invalid("nextResetAt", "Restore null for a Purchase.");
    return Result.succeed({ featureId, kind, limit, remaining: balance });
  }
  if (resetInterval === null)
    return invalid("resetInterval", "Restore the Plan inclusion reset interval.");
  if (nextResetAt === null)
    return invalid("nextResetAt", "Restore the recorded next reset boundary.");
  const period = currentPeriod(
    recurring.activatedAt,
    resetInterval,
    nextResetAt,
    now,
    allocation.id,
  );
  if (Result.isFailure(period)) return Result.fail(period.failure);
  const { start, resetAt, resetDue } = period.success;
  return Result.succeed({
    featureId,
    kind,
    limit,
    remaining: resetDue ? limit : balance,
    resetInterval,
    resetAt,
    start,
  });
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

interface RecurringTerms {
  readonly inclusion: SynzaPlanFeature;
  readonly activatedAt: Date;
}

type MeteredTerms =
  | (MeteredSummary & { readonly start?: never; readonly resetAt?: never })
  | (RecurringSummary & { readonly start: Date });
type AllocationTerms = (BooleanSummary & { readonly start?: never }) | MeteredTerms;
interface AllocationIdentity {
  readonly customerId: string;
  readonly id: string;
}
type EffectiveAllocation = AllocationIdentity & AllocationTerms;
export type MeteredAllocation = AllocationIdentity & MeteredTerms;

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

type AllocationTables = Pick<
  typeof app,
  "synza_entitlement" | "synza_feature" | "synza_plan_feature" | "synza_plan_version"
>;
type Assignment = SynzaSubscription & { readonly allocations: readonly SynzaEntitlement[] };
type Allocation = SynzaEntitlement & {
  readonly purchase: SynzaPurchase | null;
  readonly subscription: SynzaSubscription | null;
};
type Inclusion = SynzaPlanFeature & { readonly planVersion: Pick<SynzaPlanVersion, "id"> | null };
