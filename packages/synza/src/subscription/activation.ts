/* Select vacant Free defaults and activate their exact allowances. */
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

// @lat: [[subscription#New subscriptions#Plan selection]]
export const vacantDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_subscription" | "synza_plan_version" | "synza_plan_feature">,
  customerId: Option.Option<string>,
  declarations: readonly Plan[],
  currency: Currency,
) {
  const offers = yield* selectFreeDefaults(tx, tables, declarations, currency);
  if (!offers.length || Option.isNone(customerId)) return offers;
  const rows = yield* tx.all(
    tables.synza_subscription
      .where({ customerId: customerId.value })
      .include({ planVersion: true }),
  );
  const plans = new Set<string>();
  const groups = new Set<string>();
  for (const row of rows) {
    if (row.phase === "closed" || row.endedAt !== null) continue;
    if (!row.planVersion)
      return yield* new MissingAssignmentTerms({ planVersionId: row.planVersionId });
    plans.add(row.planVersion.planId);
    if (row.planVersion.groupId !== null) groups.add(row.planVersion.groupId);
  }
  return offers.filter(
    ({ plan }) => !plans.has(plan.id) && !(plan.group && groups.has(plan.group)),
  );
});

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
