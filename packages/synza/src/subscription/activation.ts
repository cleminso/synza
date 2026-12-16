/* Activate assignments and grant the exact allowances of the selected version. */
import { DateTime, Effect, Match, Option } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { firstResetAt } from "#entitlement/period.ts";
import type { InvalidAllowancePeriod } from "#entitlement/period.ts";
import type { app, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";

type ActivationTables = Pick<
  typeof app,
  "synza_subscription" | "synza_plan_feature" | "synza_entitlement" | "synza_activity_log"
>;

type FreeActivation =
  | { readonly _tag: "Start"; readonly customerId: string }
  | { readonly _tag: "Replace"; readonly source: SynzaSubscription };

// @lat: [[subscription#New subscriptions#Activation]]
// @lat: [[subscription#Change a Plan#Replacement allowances]]
export const activateFree = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  activation: FreeActivation,
  planVersionId: string,
  activatedAt: Date,
): Effect.fn.Return<SynzaSubscription, InvalidAllowancePeriod | JazzError> {
  const { customerId, source } = Match.valueTags(activation, {
    Start: ({ customerId }) => ({ customerId, source: Option.none<SynzaSubscription>() }),
    Replace: ({ source }) => ({ customerId: source.customerId, source: Option.some(source) }),
  });
  if (Option.isSome(source))
    yield* tx.update(tables.synza_subscription, source.value.id, { endedAt: activatedAt });
  const assignment = yield* tx.insert(tables.synza_subscription, {
    customerId,
    planVersionId,
    sourceAssignmentId: Option.getOrNull(Option.map(source, (row) => row.id)),
    phase: "accepted",
    eligibility: "eligible",
    activatedAt,
  });
  yield* finishActivation(tx, tables, assignment, activatedAt, source);
  return assignment;
});

// @lat: [[subscription#New subscriptions#Activation]]
// @lat: [[subscription#Change a Plan#Replacement allowances]]
export const activatePaid = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  target: SynzaSubscription,
  activatedAt: Date,
  accessEndsAt: Date | null,
  source: Option.Option<SynzaSubscription>,
) {
  if (Option.isSome(source))
    yield* tx.update(tables.synza_subscription, source.value.id, { endedAt: activatedAt });
  yield* tx.update(tables.synza_subscription, target.id, {
    phase: "accepted",
    eligibility: "eligible",
    activatedAt,
    accessEndsAt,
  });
  yield* finishActivation(tx, tables, target, activatedAt, source);
});

// @lat: [[activity#Activity kinds]]
const finishActivation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  target: SynzaSubscription,
  activatedAt: Date,
  source: Option.Option<SynzaSubscription>,
) {
  yield* grantAllowances(tx, tables, target, activatedAt);
  const cycle = target.billingInterval
    ? { interval: target.billingInterval, intervalCount: target.billingIntervalCount }
    : {};
  const recordedAt = yield* DateTime.nowAsDate;
  yield* tx.insert(tables.synza_activity_log, {
    kind: Option.isSome(source) ? "subscription.replaced" : "subscription.activated",
    subscriptionId: target.id,
    customerId: target.customerId,
    planVersionId: target.planVersionId,
    effectiveAt: activatedAt,
    recordedAt,
    details: Option.isSome(source)
      ? { sourceAssignmentId: source.value.id, sourcePlanVersionId: source.value.planVersionId }
      : cycle,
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
