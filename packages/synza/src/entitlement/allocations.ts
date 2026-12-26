/* Read accepted grants and calculate their spendable balances without writing resets. */
import { Data, Effect, Option, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type {
  app,
  SynzaEntitlement,
  SynzaEntitlementResetInterval,
  SynzaFeature,
  SynzaPurchase,
  SynzaSubscription,
} from "#jazz/bindings/jazz.generated.ts";

import { currentPeriod } from "./period.ts";

export type UsageDecision = "check" | { readonly report: bigint };

// Report receives a complete funding set or no grants. Check receives all contributors.
// @lat: [[allowance#Decision evidence]]
export const featureAllocations = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  synzaCustomerId: string,
  feature: SynzaFeature,
  now: Date,
  decision: UsageDecision,
) {
  const assignments = yield* featureAssignments(tx, tables, synzaCustomerId, feature.id);
  const recurring = yield* resolveAllocations(tx, tables, { assignments }, now, feature);
  if (feature.kind === "boolean" && recurring.length) return recurring;
  const needed = decision === "check" ? null : shortfall(decision.report, recurring);
  if (needed === 0n) return recurring;

  const query = purchasedAllocations(tables, [synzaCustomerId], feature);
  // Exclude only zero. Jazz also returns null and negative balances for validation.
  const grants = yield* tx.all(
    feature.kind === "boolean" ? query : query.where({ balance: { ne: 0n } }),
  );
  const purchaseIds = grants.flatMap(({ purchaseId }) => (purchaseId === null ? [] : [purchaseId]));
  const sources = purchaseIds.length
    ? yield* tx.all(
        tables.synza_purchase
          .where({ id: { in: purchaseIds } })
          .select("id", "synzaCustomerId", "acceptedAt"),
      )
    : [];
  const byId = new Map(sources.map((purchase) => [purchase.id, purchase]));
  const purchases = grants.map((grant) => ({
    ...grant,
    purchase: grant.purchaseId === null ? null : (byId.get(grant.purchaseId) ?? null),
  }));
  const purchased = yield* resolveAllocations(tx, tables, { purchases }, now, feature);
  if (feature.kind === "boolean") return purchased;
  if (needed !== null) return shortfall(needed, purchased) > 0n ? [] : recurring.concat(purchased);
  if (recurring.length || purchased.length) return recurring.concat(purchased);

  // Only Check distinguishes an exhausted allowance from absence.
  const exhausted = query.where({ balance: 0n }).include({ purchase: true });
  const first = yield* tx.one(exhausted);
  if (Option.isNone(first)) return [];
  // A future Purchase cannot establish absence of an earlier eligible grant.
  const acceptedAt = first.value.purchase?.acceptedAt;
  const evidence = acceptedAt && acceptedAt > now ? yield* tx.all(exhausted) : [first.value];
  return yield* resolveAllocations(tx, tables, { purchases: evidence }, now, feature);
});

function shortfall(units: bigint, grants: readonly Allocation[]) {
  for (const grant of grants) {
    units -= grant.remaining ?? 0n;
    if (units <= 0n) return 0n;
  }
  return units;
}

// @lat: [[entitlement#Grant allocations]]
const rejectCompetingClaims = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  synzaFeatureId: string,
  selected: readonly PurchasedAllocation[],
) {
  const purchaseIds = selected.flatMap(({ purchaseId }) =>
    purchaseId === null ? [] : [purchaseId],
  );
  // On Jazz beta.11, ordering by Purchase ID changed the observed SQLite plan
  // from a Feature-only search to a Purchase/Feature search for multiple Purchases.
  const [claim] = yield* tx.all(
    tables.synza_entitlement
      .where({
        purchaseId: { in: purchaseIds },
        synzaFeatureId,
        id: { notIn: selected.map((row) => row.id) },
      })
      .orderBy("purchaseId", "asc")
      .select("id")
      .limit(1),
  );
  if (claim)
    return yield* Effect.fromResult(
      invalid(claim, "synzaFeatureId", "Keep one allocation per source and Feature."),
    );
});

// @lat: [[customer#Customer summaries]]
export const entitlementSummaries = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  synzaCustomerIds: string[],
  assignments: readonly Assignment[],
  now: Date,
) {
  const purchases = yield* tx.all(
    purchasedAllocations(tables, synzaCustomerIds).include({ purchase: true }),
  );
  const grants = yield* resolveAllocations(tx, tables, { assignments, purchases }, now);
  const summaries = new Map<string, EntitlementSummary[]>();
  for (const { synzaCustomerId, featureId, limit, remaining, period } of grants) {
    const summary: EntitlementSummary =
      limit === null
        ? { featureId, kind: "boolean" }
        : {
            featureId,
            kind: "metered",
            limit,
            remaining,
            ...(period && { resetInterval: period.resetInterval, resetAt: period.resetAt }),
          };
    const customer = summaries.get(synzaCustomerId);
    if (customer) customer.push(summary);
    else summaries.set(synzaCustomerId, [summary]);
  }
  return summaries;
});

// @lat: [[entitlement#Check Feature access]]
const resolveAllocations = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  {
    assignments = [],
    purchases = [],
  }: {
    readonly assignments?: readonly Assignment[];
    readonly purchases?: readonly PurchasedAllocation[];
  },
  now: Date,
  feature?: SynzaFeature,
) {
  const eligible = yield* Effect.fromResult(selectEligibleGrants(assignments, purchases, now));
  if (feature && purchases.length) yield* rejectCompetingClaims(tx, tables, feature.id, purchases);
  if (!eligible.length) return [];
  let byId: Map<string, SynzaFeature> | undefined;
  if (!feature) {
    const definitions = yield* tx.all(
      tables.synza_feature.where({
        id: { in: [...new Set(eligible.map(({ grant }) => grant.synzaFeatureId))] },
      }),
    );
    byId = new Map(definitions.map((row) => [row.id, row]));
  }
  const rows = [];
  for (const { grant, anchor } of eligible) {
    const definition = feature ?? byId?.get(grant.synzaFeatureId);
    if (definition?.id !== grant.synzaFeatureId)
      return yield* Effect.fromResult(invalid(grant, "synzaFeatureId"));
    rows.push(yield* Effect.fromResult(calculateBalance(grant, definition, anchor, now)));
  }
  return rows;
});

type AssignmentTables = Tables & Pick<typeof app, "synza_subscription" | "synza_purchase">;
type Assignment = SynzaSubscription & { allocations: SynzaEntitlement[] };
type PurchasedAllocation = SynzaEntitlement & {
  purchase: Pick<SynzaPurchase, "id" | "synzaCustomerId" | "acceptedAt"> | null;
};

const featureAssignments = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  synzaCustomerId: string,
  synzaFeatureId: string,
) {
  const sources = yield* tx.all(
    tables.synza_subscription.where({ synzaCustomerId, phase: "accepted", endedAt: null }),
  );
  if (!sources.length) return [];
  // With multiple assignments, SQLite on Jazz beta.11 used the Subscription/Feature
  // index in this order. Without it, the observed plan searched by Feature alone.
  const grants = yield* tx.all(
    tables.synza_entitlement
      .where({ subscriptionId: { in: sources.map((source) => source.id) }, synzaFeatureId })
      .orderBy("subscriptionId", "asc"),
  );
  const bySubscription = new Map<string, SynzaEntitlement[]>();
  for (const grant of grants) {
    if (grant.subscriptionId === null)
      return yield* Effect.fromResult(invalid(grant, "subscriptionId/purchaseId"));
    const group = bySubscription.get(grant.subscriptionId);
    if (group) group.push(grant);
    else bySubscription.set(grant.subscriptionId, [grant]);
  }
  return sources.map((source) => ({ ...source, allocations: bySubscription.get(source.id) ?? [] }));
});

function purchasedAllocations(tables: Tables, synzaCustomerIds: string[], feature?: SynzaFeature) {
  return tables.synza_entitlement.where({
    synzaCustomerId: { in: synzaCustomerIds },
    subscriptionId: null,
    ...(feature && { synzaFeatureId: feature.id }),
  });
}

function selectEligibleGrants(
  assignments: readonly Assignment[],
  purchases: readonly PurchasedAllocation[],
  now: Date,
) {
  return Result.gen(function* () {
    const eligible: { grant: SynzaEntitlement; anchor: Date | null }[] = [];
    for (const source of assignments) {
      if (source.phase !== "accepted" || source.endedAt !== null) continue;
      const seen = new Set<string>();
      for (const grant of source.allocations) {
        if (grant.purchaseId !== null || grant.subscriptionId !== source.id)
          return yield* invalid(grant, "subscriptionId/purchaseId");
        if (grant.synzaCustomerId !== source.synzaCustomerId)
          return yield* invalid(grant, "synzaCustomerId");
        if (seen.has(grant.synzaFeatureId))
          return yield* invalid(
            grant,
            "synzaFeatureId",
            "Keep one allocation per source and Feature.",
          );
        seen.add(grant.synzaFeatureId);
        if (!source.activatedAt) return yield* invalid(grant, "activatedAt");
        if (!source.eligibility) return yield* invalid(grant, "eligibility");
        if (
          source.eligibility === "eligible" &&
          source.activatedAt <= now &&
          (source.accessEndsAt === null || now < source.accessEndsAt)
        )
          eligible.push({ grant, anchor: source.activatedAt });
      }
    }
    const purchasedFeatures = new Set<string>();
    for (const grant of purchases) {
      if (grant.purchaseId === null) return yield* invalid(grant, "subscriptionId/purchaseId");
      const { purchase } = grant;
      if (!purchase) return yield* invalid(grant, "purchaseId");
      if (purchase.synzaCustomerId !== grant.synzaCustomerId)
        return yield* invalid(grant, "synzaCustomerId");
      const key = `${grant.purchaseId}:${grant.synzaFeatureId}`;
      if (purchasedFeatures.has(key))
        return yield* invalid(
          grant,
          "synzaFeatureId",
          "Keep one allocation per source and Feature.",
        );
      purchasedFeatures.add(key);
      if (!purchase.acceptedAt) return yield* invalid(grant, "acceptedAt");
      if (purchase.acceptedAt <= now) eligible.push({ grant, anchor: null });
    }
    return eligible;
  });
}

// @lat: [[allowance#Stored period marker]]
function calculateBalance(
  grant: SynzaEntitlement,
  { featureId, kind }: SynzaFeature,
  anchor: Date | null,
  now: Date,
) {
  return Result.gen(function* () {
    const { id, synzaCustomerId, limit, balance, resetInterval, nextResetAt } = grant;
    const invalidAccounting = (field: string, message = `Restore the accepted ${field}.`) =>
      Result.fail(new InvalidEntitlementAccounting({ entitlementId: id, field, message }));
    if (kind === "boolean") {
      if (limit !== null) return yield* invalidAccounting("limit");
      if (balance !== null) return yield* invalidAccounting("balance");
      if (resetInterval !== null) return yield* invalidAccounting("resetInterval");
      if (nextResetAt !== null) return yield* invalidAccounting("nextResetAt");
      return { id, synzaCustomerId, featureId, limit, remaining: balance, period: null };
    }
    if (limit === null || !isValidMeteredLimit(limit)) return yield* invalidAccounting("limit");
    if (balance === null || balance < 0n || balance > limit)
      return yield* invalidAccounting("balance", "Restore a balance between zero and the limit.");
    if (!anchor) {
      if (resetInterval !== null) return yield* invalidAccounting("resetInterval");
      if (nextResetAt !== null) return yield* invalidAccounting("nextResetAt");
      return { id, synzaCustomerId, featureId, limit, remaining: balance, period: null };
    }
    if (!resetInterval) return yield* invalidAccounting("resetInterval");
    if (!nextResetAt) return yield* invalidAccounting("nextResetAt");
    const { start, resetAt, resetDue } = yield* currentPeriod(
      anchor,
      resetInterval,
      nextResetAt,
      now,
      id,
    );
    return {
      id,
      synzaCustomerId,
      featureId,
      limit,
      remaining: resetDue ? limit : balance,
      period: { start, resetAt, resetInterval },
    };
  });
}

// The limit applies to one metered allocation, not the combined balance.
// @lat: [[purchase#Grant access or units]]
export function isValidMeteredLimit(limit: bigint): boolean {
  return limit > 0n && limit <= Number.MAX_SAFE_INTEGER;
}

type Tables = Pick<typeof app, "synza_entitlement" | "synza_feature">;
export type Allocation = Result.Result.Success<ReturnType<typeof calculateBalance>>;
interface Units {
  readonly featureId: string;
  readonly kind: "metered";
  readonly limit: bigint;
  readonly remaining: bigint;
}
interface Recurring extends Units {
  readonly resetInterval: SynzaEntitlementResetInterval;
  readonly resetAt: Date;
}
export type EntitlementSummary =
  | { readonly featureId: string; readonly kind: "boolean" }
  | Units
  | Recurring;

function invalid(
  grant: Pick<SynzaEntitlement, "id">,
  field: string,
  message = `Restore the allocation's ${field}.`,
) {
  return Result.fail(new InvalidEntitlementSource({ entitlementId: grant.id, field, message }));
}
class InvalidEntitlementSource extends Data.TaggedError("InvalidEntitlementSource")<{
  entitlementId: string;
  field: string;
  message: string;
}> {}
class InvalidEntitlementAccounting extends Data.TaggedError("InvalidEntitlementAccounting")<{
  entitlementId: string;
  field: string;
  message: string;
}> {}
