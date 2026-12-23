/* Accept assignments, allowances and Activity in the caller's transaction. */
import { DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { FreeOffer } from "#catalog/offers.ts";
import { isFreeVersion } from "#catalog/offers.ts";
import { grantSubscription } from "#entitlement/grants.ts";
import type { app, SynzaSubscription, SynzaPlanFeature } from "#jazz/bindings/jazz.generated.ts";

import { matches, SubscriptionConflict } from "./start.ts";
import type { StartEvidence } from "./start.ts";

export type ActivationTables = Pick<
  typeof app,
  | "synza_subscription"
  | "synza_plan_version"
  | "synza_customer"
  | "synza_entitlement"
  | "synza_plan_feature"
  | "synza_activity_log"
>;

// @lat: [[subscription#Change a Plan#Replacement allowances]]
export const activateFree = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  customerId: string,
  { planVersion, inclusions }: FreeOffer,
  activatedAt: Date,
  source?: SynzaSubscription,
) {
  const assignment = yield* tx.insert(tables.synza_subscription, {
    customerId,
    planVersionId: planVersion.id,
    phase: "accepted",
    activatedAt,
    eligibility: "eligible",
  });
  yield* grantActivation(tx, tables, assignment, activatedAt, inclusions, source);
});

// @lat: [[subscription#New subscriptions#Activation]]
export const acceptStart = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: ActivationTables,
  { terms, state, record }: StartEvidence<unknown, E>,
) {
  const { customerId, selectionId, sourceAssignmentId } = terms;
  const owner = Option.getOrUndefined(
    yield* tx.one(
      tables.synza_customer
        .where({ id: customerId })
        .select("id")
        .include({
          subscriptions: tables.synza_subscription.where({ endedAt: null }).include({
            planVersion: tables.synza_plan_version.select(
              "planId",
              "groupId",
              "prices",
              "priceCurrency",
            ),
          }),
        }),
    ),
  );
  const rows = owner?.subscriptions ?? [];
  const target = rows.find((row) => row.id === selectionId);
  if (!target?.planVersion || !matches(target, terms))
    return yield* new SubscriptionConflict({ selectionId });
  if (target.phase === "accepted") {
    yield* record(tx, true);
    return { accepted: true, changed: undefined };
  }
  // @lat: [[webhookProcessing#Concurrency and ordering]]
  if (target.phase === "closed" && state.status === "closed") {
    yield* record(tx, false);
    return { accepted: false, changed: undefined };
  }
  if (target.phase !== "pending") return yield* new SubscriptionConflict({ selectionId });
  yield* record(tx, false);
  if (state.status === "closed")
    yield* tx.update(tables.synza_subscription, selectionId, { phase: "closed" });
  if (state.status !== "active") return { accepted: false, changed: undefined };

  // @lat: [[authorization#Host boundary]]
  const { groupId, planId } = target.planVersion;
  const source = rows.find((row) => row.id === sourceAssignmentId);
  if (
    (sourceAssignmentId !== null &&
      (!source?.planVersion ||
        !isFreeVersion(source.planVersion) ||
        source.phase !== "accepted" ||
        !groupId ||
        source.planVersion.groupId !== groupId ||
        source.accessEndsAt)) ||
    rows.some(
      (row) =>
        row.id !== selectionId &&
        row.id !== sourceAssignmentId &&
        row.phase !== "closed" &&
        (!row.planVersion ||
          row.planVersion.planId === planId ||
          (groupId !== null && row.planVersion.groupId === groupId)),
    )
  )
    return yield* new SubscriptionConflict({ selectionId });
  const activatedAt = yield* DateTime.nowAsDate;
  yield* activateSelection(tx, tables, target, activatedAt, source);
  return { accepted: true, changed: customerId };
});

// @lat: [[subscription#New subscriptions#Activation]]
export const activateSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  target: SynzaSubscription,
  activatedAt: Date,
  source?: SynzaSubscription,
  accessEndsAt: Date | null = null,
) {
  yield* tx.update(tables.synza_subscription, target.id, {
    phase: "accepted",
    eligibility: "eligible",
    activatedAt,
    accessEndsAt,
  });
  const inclusions = yield* tx.all(
    tables.synza_plan_feature.where({ planVersionId: target.planVersionId }),
  );
  yield* grantActivation(tx, tables, target, activatedAt, inclusions, source);
});

// @lat: [[subscription#Change a Plan#Replacement allowances]]
const grantActivation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ActivationTables,
  assignment: SynzaSubscription,
  activatedAt: Date,
  inclusions: readonly SynzaPlanFeature[],
  source?: SynzaSubscription,
) {
  const { customerId, planVersionId, billingInterval, billingIntervalCount } = assignment;
  if (source) yield* tx.update(tables.synza_subscription, source.id, { endedAt: activatedAt });
  yield* grantSubscription(tx, tables, assignment, activatedAt, inclusions);
  // @lat: [[activity#Activity kinds]]
  yield* tx.insert(tables.synza_activity_log, {
    kind: source ? "subscription.replaced" : "subscription.activated",
    customerId,
    subscriptionId: assignment.id,
    planVersionId,
    recordedAt: activatedAt,
    effectiveAt: activatedAt,
    details: {
      ...(source && { sourceAssignmentId: source.id, sourcePlanVersionId: source.planVersionId }),
      ...(billingInterval && { interval: billingInterval, intervalCount: billingIntervalCount }),
    },
  });
});
