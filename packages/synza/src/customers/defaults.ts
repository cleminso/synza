import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { initialMeteredAllowance } from "#allowances/accounting.ts";
import { selectReadyVersions, type PlanFields } from "#catalog/versions.ts";
import { assignmentStateAt } from "#subscriptions/assignments.ts";
import { hasAcceptedFuturePurchase } from "#subscriptions/occupancy.ts";

import type { CustomerProvider } from "./integration.ts";
import { CustomerError } from "./profile.ts";
import type { CustomerRow, CustomerTables, DefaultAssignmentInsert } from "./profile.ts";

// @lat: [[customers#Free defaults]]
// The caller accepts these writes with its setup or verified termination.
// Read provider occupancy in this transaction; do not synchronize the provider.
// A supplied Customer is checked in this attempt; callers without it load once here.
export const ensureFreeDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CustomerTables,
  options: {
    readonly customerRowId: string;
    readonly customer?: CustomerRow | undefined;
    readonly now: Date;
    readonly groupId?: string | undefined;
    readonly occupiedPlanVersions: CustomerProvider["occupiedPlanVersions"];
  },
) {
  const { customerRowId, now } = options;
  if (!Number.isFinite(now.getTime())) {
    return yield* new CustomerError({ code: "INVALID_INPUT", message: "Invalid default instant." });
  }
  const customers =
    options.customer === undefined
      ? yield* tx.all(tables.synza_customers.where({ id: customerRowId }))
      : [options.customer];
  const customer = customers[0];
  if (
    customers.length !== 1 ||
    !customer ||
    customer.id !== customerRowId ||
    customer.removalId !== null
  ) {
    return yield* new CustomerError({
      code: "CONFLICT",
      message: "Customer lifecycle state changed.",
    });
  }
  // Both occupancy checks use retained exact versions, not the Plan's current Group.
  const versions = yield* tx.all(tables.synza_products);
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: customerRowId }),
  );
  // @lat: [[subscriptions#Scheduled activation]]
  // Assignments and retained future selections occupy their exact versions.
  const occupiedAssignments = yield* Effect.try({
    try: () => assignments.filter((row) => assignmentStateAt(row, now) !== "ended"),
    catch: () =>
      new CustomerError({
        code: "INTERNAL_ERROR",
        message: "Stored assignment lifecycle is invalid.",
      }),
  });
  const purchases = yield* tx.all(tables.synza_purchases.where({ customerId: customerRowId }));
  const occupiedPurchases = yield* Effect.try({
    try: () =>
      purchases.filter(
        (row) => row.outcome === "unresolved" || hasAcceptedFuturePurchase(row, assignments),
      ),
    catch: () =>
      new CustomerError({
        code: "OUTCOME_UNKNOWN",
        message: "Purchase occupancy evidence is incomplete.",
      }),
  });
  const occupied = [
    ...occupiedAssignments.map((row) => row.planVersionId),
    ...occupiedPurchases.map((row) => row.planVersionId),
    ...(yield* options.occupiedPlanVersions(tx, customerRowId)),
  ];
  const defaults = selectFreeDefaults(versions, occupied, options.groupId);
  if (defaults instanceof CustomerError) return yield* defaults;
  const newAssignments: { readonly id: string; readonly planVersionId: string }[] = [];
  for (const version of defaults) {
    // @lat: [[subscriptions#Assignment identity]]
    // Default occupancy and coverage rules differ from replacement rules.
    const assignment = yield* tx.insert(tables.synza_subscriptions, {
      customerId: customerRowId,
      planVersionId: version.id,
      effectiveAt: now,
      coverageEndsAt: null,
    } satisfies DefaultAssignmentInsert);
    newAssignments.push({ id: assignment.id, planVersionId: version.id });
    const terms = yield* tx.all(tables.synza_product_features.where({ planVersionId: version.id }));
    for (const term of terms) {
      // @lat: [[allowances#Safety requirements]]
      // Only a newly accepted default gets fresh allocation identities and clocks.
      yield* tx.insert(tables.synza_entitlements, {
        customerId: customerRowId,
        subscriptionId: assignment.id,
        productFeatureId: term.id,
        featureId: term.featureId,
        ...(term.limit === null ? {} : initialMeteredAllowance(now)),
      });
    }
  }
  return newAssignments;
});

// @lat: [[customers#Free defaults]]
function selectFreeDefaults<A extends PlanFields & { readonly id: string }>(
  versions: readonly A[],
  occupiedVersionIds: readonly string[],
  onlyGroupId: string | undefined,
): readonly A[] | CustomerError {
  const byVersion = new Map(versions.map((version) => [version.id, version]));
  const groups = new Set<string>();
  const plans = new Set<string>();
  for (const id of occupiedVersionIds) {
    const version = byVersion.get(id);
    if (version === undefined) {
      return new CustomerError({
        code: "INTERNAL_ERROR",
        message: "An occupied Plan version is missing.",
      });
    }
    plans.add(version.planId);
    if (version.groupId !== null) groups.add(version.groupId);
  }
  const defaults: A[] = [];
  for (const version of selectReadyVersions(versions)) {
    const { planId, groupId } = version;
    if (
      !version.isDefault ||
      version.amountMinor !== null ||
      groupId === null ||
      (onlyGroupId !== undefined && groupId !== onlyGroupId) ||
      groups.has(groupId) ||
      plans.has(planId)
    )
      continue;
    groups.add(groupId);
    plans.add(planId);
    defaults.push(version);
  }
  return defaults;
}
