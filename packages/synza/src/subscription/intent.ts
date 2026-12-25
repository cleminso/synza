/* Record confirmed future terms and their withdrawal with the accepted assignment. */
import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { occurrenceIdentity } from "#api/notifications.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";

import { assignmentTerms, selectionTerms } from "./terms.ts";
import type { SubscriptionWithVersion, VersionedSubscription } from "./terms.ts";

type Tables = Pick<BillingContext["tables"], "synza_activity_log">;

// @lat: [[activity#Activity kinds]]
export const recordClearance = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  customer: Pick<SynzaCustomer, "id" | "customerId">,
  source: VersionedSubscription,
  now: Date,
  target?: SubscriptionWithVersion,
) {
  const endsAt = target?.billingInterval ? null : source.accessEndsAt;
  const activity = yield* tx.insert(tables.synza_activity_log, {
    kind: "subscription.intent_cleared",
    synzaCustomerId: source.synzaCustomerId,
    subscriptionId: source.id,
    planVersionId: source.planVersionId,
    recordedAt: now,
    effectiveAt: now,
    details: {
      ...(!target?.billingInterval && { cutoff: endsAt?.toISOString() ?? null }),
      ...(target && { targetAssignmentId: target.id, targetPlanVersionId: target.planVersionId }),
    },
  });
  return {
    name: "subscription.intent_cleared",
    payload: {
      ...occurrenceIdentity(activity, customer),
      assignment: assignmentTerms(source),
      endsAt,
      // Withdrawal of a paid intent must not require the target's Plan relation.
      target: target ? selectionTerms(target, target.planVersion?.planId ?? null) : null,
      scheduledFor: target?.boundaryAt ?? null,
    },
  } as const;
});

export const recordEndSchedule = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  customer: Pick<SynzaCustomer, "id" | "customerId">,
  source: VersionedSubscription,
  now: Date,
  endsAt: Date,
) {
  const activity = yield* tx.insert(tables.synza_activity_log, {
    kind: "subscription.end_scheduled",
    synzaCustomerId: source.synzaCustomerId,
    subscriptionId: source.id,
    planVersionId: source.planVersionId,
    recordedAt: now,
    effectiveAt: endsAt,
    details: { cutoff: endsAt.toISOString() },
  });
  return {
    name: "subscription.end_scheduled",
    payload: {
      ...occurrenceIdentity(activity, customer),
      assignment: assignmentTerms(source),
      endsAt,
    },
  } as const;
});

export const recordChangeSchedule = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  customer: Pick<SynzaCustomer, "id" | "customerId">,
  source: VersionedSubscription,
  now: Date,
  target: VersionedSubscription,
  scheduledFor: Date,
) {
  const activity = yield* tx.insert(tables.synza_activity_log, {
    kind: "subscription.change_scheduled",
    synzaCustomerId: source.synzaCustomerId,
    subscriptionId: source.id,
    planVersionId: source.planVersionId,
    recordedAt: now,
    effectiveAt: scheduledFor,
    details: {
      targetAssignmentId: target.id,
      targetPlanVersionId: target.planVersionId,
      ...(target.billingInterval && {
        interval: target.billingInterval,
        intervalCount: target.billingIntervalCount,
      }),
    },
  });
  return {
    name: "subscription.change_scheduled",
    payload: {
      ...occurrenceIdentity(activity, customer),
      source: assignmentTerms(source),
      target: assignmentTerms(target),
      scheduledFor,
    },
  } as const;
});
