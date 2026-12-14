import { DateTime, Effect } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { firstResetAt, type InvalidAllowancePeriod } from "#entitlement/period.ts";
import type { app, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";

type ActivationTables = Pick<
  typeof app,
  "synza_subscription" | "synza_plan_feature" | "synza_entitlement" | "synza_activity_log"
>;

// @lat: [[customerLifecycle#Save acceptance]]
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

  // @lat: [[allowance#Stored period marker]]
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

  // @lat: [[activity#Activity kinds]]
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
