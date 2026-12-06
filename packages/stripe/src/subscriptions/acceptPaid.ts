import { DateTime, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "synza/error";
import {
  completePurchase,
  type PurchaseCompletionEvidence,
  type SubscribeResult,
} from "synza/subscription";

import { acceptAcquiredInvoiceObservation } from "#invoices/observations.ts";
import type { PaidPurchaseExecutionTables } from "#subscriptions/execute.ts";
import {
  acceptAssignmentObservation,
  type readAssignmentObservation,
} from "#subscriptions/observations.ts";
import type { PurchaseOwnership } from "#subscriptions/purchase.ts";
import { makePurchaseFacts, retireAcceptedAction } from "#subscriptions/purchase.ts";
import type { VerifiedSubscriptionEvidence } from "#subscriptions/settlement.ts";

export const acceptedPurchaseResult = {
  status: "accepted",
  paymentUrl: null,
  requiredAction: null,
} satisfies SubscribeResult;

// @lat: [[subscriptions#Accepted access]]
// Callers fence route-specific evidence first. All paid activation writes share
// their transaction, including Checkout's original-source observation.
export const acceptPaid = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseExecutionTables,
  operation: PurchaseOwnership,
  evidence: VerifiedSubscriptionEvidence & {
    readonly appliedTerms: NonNullable<VerifiedSubscriptionEvidence["appliedTerms"]>;
  },
  scope: { readonly accountId: string; readonly livemode: boolean },
  route:
    | {
        readonly kind: "checkout";
        readonly checkoutSessionId: string;
        readonly subscriptionId: string;
        readonly sourceCancellation?:
          | {
              readonly proof: NonNullable<
                Extract<PurchaseCompletionEvidence, { kind: "paidService" }>["sourceCancellation"]
              >;
              readonly observation: Effect.Success<ReturnType<typeof readAssignmentObservation>>;
              readonly cancelAtPeriodEnd: boolean;
            }
          | undefined;
      }
    | { readonly kind: "direct" }
    | {
        readonly kind: "scheduled";
        readonly subscriptionId: string;
      },
) {
  if (evidence.status !== "active")
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Paid activation requires active target service.",
      }),
    );
  const sourceCancellation = route.kind === "checkout" ? route.sourceCancellation : undefined;
  const verifiedAt = new Date(evidence.verifiedAt);
  const completion = yield* completePurchase(tx, tables, operation.id, {
    now: yield* DateTime.nowAsDate,
    providerFacts: makePurchaseFacts(tables),
    evidence: {
      ...(route.kind === "scheduled"
        ? { kind: "scheduledService" as const }
        : { kind: "paidService" as const }),
      customerRowId: operation.customerId,
      planVersionId: operation.planVersionId,
      sourceAssignmentId: operation.sourceAssignmentId,
      verifiedAt,
      ...(sourceCancellation ? { sourceCancellation: sourceCancellation.proof } : {}),
      coverage: {
        startsAt: new Date(evidence.periodStartsAt),
        endsAt: new Date(evidence.periodEndsAt),
        verifiedAt,
      },
    },
  });
  const invoiceProjectionWritten = yield* acceptAcquiredInvoiceObservation(
    tx,
    tables,
    {
      ...scope,
      stripeCustomerId: operation.stripeCustomerId!,
      invoiceId: evidence.invoice.id,
      type: "invoice.paid",
    },
    { invoice: evidence.invoice, expectedRevision: evidence.invoiceRevision },
    "subscriptionAcceptance",
  );
  yield* tx.update(tables.synza_stripe_subscription, operation.stripeId, {
    ...(route.kind === "checkout"
      ? { checkoutSessionId: route.checkoutSessionId, subscriptionId: route.subscriptionId }
      : route.kind === "scheduled"
        ? { subscriptionId: route.subscriptionId }
        : {}),
    ...retireAcceptedAction({ ...operation, outcome: "accepted" }),
    currentPeriodStartAt: new Date(evidence.periodStartsAt),
    currentPeriodEndAt: new Date(evidence.periodEndsAt),
    observationRevision: crypto.randomUUID(),
    appliedSubscriptionItemId: evidence.appliedTerms.subscriptionItemId,
    status: "active",
    cancelAtPeriodEnd: evidence.cancelAtPeriodEnd,
    subscriptionScheduleId: evidence.subscriptionScheduleId,
  });
  if (sourceCancellation)
    yield* acceptAssignmentObservation(tx, tables, sourceCancellation.observation.identity, {
      cancelAtPeriodEnd: sourceCancellation.cancelAtPeriodEnd,
    });
  return {
    changed: completion.changed,
    invoiceProjectionWritten,
    result: acceptedPurchaseResult,
  };
});
