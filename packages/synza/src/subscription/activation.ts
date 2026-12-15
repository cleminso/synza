/* Resolve subscription occupancy and activate Free assignments with their exact allowances. */
import { Data, DateTime, Effect, Option } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import type { Plan } from "#catalog/declarations.ts";
import { selectFreeDefaults } from "#catalog/selection.ts";
import { firstResetAt } from "#entitlement/period.ts";
import type { InvalidAllowancePeriod } from "#entitlement/period.ts";
import type {
  app,
  SynzaSubscription,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";

class MissingAssignmentTerms extends Data.TaggedError("MissingAssignmentTerms")<{
  planVersionId: string;
}> {}

// @lat: [[customer#Free defaults]]
export const vacantDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_subscription" | "synza_plan_version" | "synza_plan_feature">,
  customerId: Option.Option<string>,
  declarations: readonly Plan[],
  currency: Currency,
) {
  const offers = yield* selectFreeDefaults(tx, tables, declarations, currency);
  if (!offers.length || Option.isNone(customerId)) return offers;
  const occupied = yield* occupiedPlans(tx, tables, customerId.value);
  const plans = new Set(occupied.map(({ version }) => version.planId));
  const groups = new Set(occupied.map(({ version }) => version.groupId));
  return offers.filter(
    ({ plan }) => !plans.has(plan.id) && !(plan.group && groups.has(plan.group)),
  );
});

// @lat: [[subscription#New subscriptions#Plan selection]]
export const occupiedPlans = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_subscription">,
  customerId: string,
) {
  const rows = yield* tx.all(
    tables.synza_subscription.where({ customerId }).include({ planVersion: true }),
  );
  const occupied = [];
  for (const row of rows) {
    if (row.phase === "closed" || row.endedAt !== null) continue;
    if (!row.planVersion)
      return yield* new MissingAssignmentTerms({ planVersionId: row.planVersionId });
    occupied.push({ subscription: row, version: row.planVersion });
  }
  return occupied;
});

type ActivationTables = Pick<
  typeof app,
  "synza_subscription" | "synza_plan_feature" | "synza_entitlement" | "synza_activity_log"
>;

// @lat: [[subscription#New subscriptions#Activation]]
export const activateFree = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  customerId: string,
  planVersionId: string,
  activatedAt: Date,
): Effect.fn.Return<SynzaSubscription, InvalidAllowancePeriod | JazzError> {
  const assignment = yield* tx.insert(tables.synza_subscription, {
    customerId,
    planVersionId,
    phase: "accepted",
    eligibility: "eligible",
    activatedAt,
  });
  yield* grantAllowances(tx, tables, assignment, activatedAt);

  const recordedAt = yield* DateTime.nowAsDate;
  yield* tx.insert(tables.synza_activity_log, {
    customerId,
    subscriptionId: assignment.id,
    planVersionId,
    kind: "subscription.activated",
    effectiveAt: activatedAt,
    recordedAt,
    details: {},
  });
  return assignment;
});

// @lat: [[subscription#Change a Plan#Replacement allowances]]
export const replaceFree = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  source: SynzaSubscription,
  planVersionId: string,
  activatedAt: Date,
) {
  const { customerId } = source;
  yield* tx.update(tables.synza_subscription, source.id, { endedAt: activatedAt });
  const assignment = yield* tx.insert(tables.synza_subscription, {
    customerId,
    planVersionId,
    sourceAssignmentId: source.id,
    phase: "accepted",
    eligibility: "eligible",
    activatedAt,
  });
  yield* grantAllowances(tx, tables, assignment, activatedAt);

  // @lat: [[activity#Activity kinds]]
  const recordedAt = yield* DateTime.nowAsDate;
  yield* tx.insert(tables.synza_activity_log, {
    customerId,
    subscriptionId: assignment.id,
    planVersionId,
    kind: "subscription.replaced",
    effectiveAt: activatedAt,
    recordedAt,
    details: { sourceAssignmentId: source.id, sourcePlanVersionId: source.planVersionId },
  });
});

// @lat: [[allowance#Stored period marker]]
const grantAllowances = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<ActivationTables, "synza_plan_feature" | "synza_entitlement">,
  assignment: SynzaSubscription,
  activatedAt: Date,
) {
  const { customerId, planVersionId } = assignment;
  const inclusions = yield* tx.all(tables.synza_plan_feature.where({ planVersionId }));
  for (const { featureId, limit, resetInterval } of inclusions) {
    let nextResetAt: Date | null = null;
    if (resetInterval !== null) {
      nextResetAt = yield* Effect.fromResult(firstResetAt(activatedAt, resetInterval));
    }
    yield* tx.insert(tables.synza_entitlement, {
      customerId,
      subscriptionId: assignment.id,
      featureId,
      limit,
      balance: limit,
      nextResetAt,
    });
  }
});
