import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { PurchaseCompletionEvidence } from "synza/subscription";

import { writeInvoiceProjection } from "#invoices/projection.ts";
import { acceptAssignmentObservation } from "#subscriptions/observations.ts";

import type { verifyAppliedSubscriptionTerms } from "./appliedTerms.ts";
import type { PaidPurchaseTables } from "./sourceState.ts";
import {
  completePurchase,
  purchaseCompletionStore,
  retireAcceptedAction,
  type PurchaseOperation,
} from "./state.ts";

// @lat: [[application#Acceptance composition]]
// The caller verifies provider evidence outside retries and rechecks its original
// schedule, observation and sender fences inside this supplied transaction.
export const completeScheduledPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  options: {
    readonly operation: PurchaseOperation;
    readonly now: Date;
    readonly evidence: Extract<PurchaseCompletionEvidence, { kind: "scheduledService" }>;
    readonly provider:
      | {
          readonly kind: "paid";
          readonly subscriptionId: string;
          readonly applied: NonNullable<
            Effect.Success<ReturnType<typeof verifyAppliedSubscriptionTerms>>
          >;
          readonly invoice: Parameters<typeof writeInvoiceProjection>[2];
        }
      | {
          readonly kind: "free";
          readonly observation: Parameters<typeof acceptAssignmentObservation>[2];
          readonly values: Parameters<typeof acceptAssignmentObservation>[3];
        };
  },
) {
  const { operation, provider } = options;
  const completion = yield* completePurchase(tx, tables, operation.id, {
    now: options.now,
    occupancy: purchaseCompletionStore(tables),
    evidence: options.evidence,
  });
  if (provider.kind === "paid") {
    yield* writeInvoiceProjection(tx, tables, provider.invoice);
    yield* tx.update(tables.synza_stripe_subscription, operation.stripeId, {
      ...retireAcceptedAction({ ...operation, outcome: "accepted" }),
      subscriptionId: provider.subscriptionId,
      appliedSubscriptionItemId: provider.applied.appliedTerms.subscriptionItemId,
      status: provider.applied.status,
      cancelAtPeriodEnd: provider.applied.cancelAtPeriodEnd,
      subscriptionScheduleId: provider.applied.subscriptionScheduleId,
      observationRevision: crypto.randomUUID(),
      currentPeriodStartAt: new Date(provider.applied.periodStartsAt),
      currentPeriodEndAt: new Date(provider.applied.periodEndsAt),
    });
  } else {
    yield* tx.update(tables.synza_stripe_subscription, operation.stripeId, {
      ...retireAcceptedAction({ ...operation, outcome: "accepted" }),
    });
    yield* acceptAssignmentObservation(tx, tables, provider.observation, provider.values);
  }
  return completion;
});
