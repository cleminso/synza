import { Effect } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import type { SubscriptionCallbacks } from "synza/subscription";

import { consumeInvoiceObservation } from "#invoices/observations.ts";
import {
  consumePaymentMethodObservation,
  type PaymentMethodObservationTables,
} from "#payment-methods/observations.ts";
import type { PaidPurchaseExecutionTables as PaidPurchaseTables } from "#subscriptions/execute.ts";
import type { SubscriptionReadTables } from "#subscriptions/read.ts";
import { consumeInvoicePaid, consumeSubscriptionUpdate } from "#subscriptions/reconcileCoverage.ts";
import { consumeScheduleNotification } from "#subscriptions/reconcileSchedule.ts";
import { consumeCheckoutCompleted } from "#subscriptions/startPaid.ts";
import { consumeUpgradeNotification } from "#subscriptions/upgrade.ts";

import { webhookFailureEvidence, webhookCompletionError } from "./inbox.ts";
import type { WebhookDiscoveryTables } from "./inbox.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  readWebhookEvent,
  webhookStorageError,
} from "./inbox.ts";
import { sameWebhookProcessingInput, type WebhookProcessingInput } from "./input.ts";

// @lat: [[stripeExecution#Processing and recovery decisions]]
export type StripeProcessorTables = PaidPurchaseTables &
  SubscriptionReadTables &
  PaymentMethodObservationTables &
  WebhookDiscoveryTables;

export type ProcessorOptions = {
  readonly db: JazzDb;
  readonly tables: StripeProcessorTables;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
  readonly on?: SubscriptionCallbacks | undefined;
};
type Claim = { readonly eventRowId: string; readonly claimId: string };

export const processWebhookClaim = Effect.fnUntraced(function* (
  options: ProcessorOptions,
  claim: Claim,
) {
  const current = yield* billingTransaction(options.db, (tx) =>
    readWebhookClaim(tx, options.tables, claim),
  ).pipe(Effect.mapError(webhookStorageError));
  if (current.status === "processed") return;
  const input = current.processingInput;
  const consume = consumeClaim(options, claim, input);
  yield* consume.pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        // @lat: [[stripeExecution#Processing and recovery decisions]]
        // Never write failure over uncertain atomic completion. Reentry uses the
        // original event and read-only verification, not a new remote operation.
        const evidence = webhookFailureEvidence(error);
        if (evidence?._tag === "WebhookCompletionUncertain") return;
        yield* billingTransaction(options.db, (tx) =>
          Effect.gen(function* () {
            const current = yield* readWebhookEvent(tx, options.tables, claim.eventRowId);
            if (current.status === "processed") return;
            const { row } = current;
            // Only confirmed replacement or completion makes this worker stale.
            // Invalid rows and storage failures must still stop the processor.
            if (row.status !== "processing" || row.claimId !== claim.claimId) return;
            const removing = sameWebhookProcessingInput(input, current.processingInput)
              ? yield* hasRemovingCustomer(tx, options.tables, current.processingInput).pipe(
                  Effect.catchIf(
                    (error) => error instanceof SynzaError && error.code === "OUTCOME_UNKNOWN",
                    () => Effect.succeed(false),
                  ),
                )
              : false;
            if (removing) {
              yield* markWebhookProcessed(tx, options.tables, row);
              return;
            }
            yield* tx.update(options.tables.synza_stripe_webhook_event, row.id, {
              status: "blocked",
              claimId: null,
              claimedAt: null,
              blockedReason:
                evidence?._tag === "WebhookEvidenceUnavailable"
                  ? "evidence_unavailable"
                  : "processing_failed",
            });
          }),
        ).pipe(Effect.mapError(webhookStorageError));
      }),
    ),
  );
});

function consumeClaim(options: ProcessorOptions, claim: Claim, input: WebhookProcessingInput) {
  return completeRemovingCustomer(options, claim, input).pipe(
    Effect.flatMap((completed) => {
      if (completed) return Effect.succeed({ changed: false });
      switch (input.kind) {
        case "paymentMethod":
          return consumePaymentMethodObservation(options, claim, input);
        case "invoice":
          return consumeInvoiceObservation(options, claim, input);
        case "upgrade":
          return consumeUpgradeNotification(options, claim, input);
        case "checkoutCompleted":
          return consumeCheckoutCompleted(options, claim, input);
        case "invoicePaid":
          return consumeInvoicePaid(options, claim, input);
        case "schedule":
          return consumeScheduleNotification(options, claim, input);
        case "lifecycle":
          return consumeSubscriptionUpdate(options, claim, input);
      }
    }),
  );
}

const unknownOwnership = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Notification Customer ownership is unconfirmed.",
  });

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// A removing Customer needs no new projection or activation; only explicit removal advances DELETE.
const completeRemovingCustomer = Effect.fnUntraced(function* (
  options: ProcessorOptions,
  claim: Claim,
  expected: WebhookProcessingInput,
) {
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readWebhookClaim(tx, options.tables, claim);
      if (current.status === "processed") return true;
      const input = current.processingInput;
      if (!sameWebhookProcessingInput(expected, input))
        return yield* Effect.fail(unknownOwnership());
      if (!(yield* hasRemovingCustomer(tx, options.tables, input))) return false;
      yield* markWebhookProcessed(tx, options.tables, current.row);
      return true;
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
});

const hasRemovingCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeProcessorTables,
  input: WebhookProcessingInput,
) {
  // These receipts retain terminal facts, even after the Customer is gone.
  if (input.type === "invoice.deleted" || input.type === "payment_method.detached") return false;
  if (input.stripeCustomerId === null) return false;
  const associations = yield* tx.all(
    tables.synza_stripe_customer.where({ stripeCustomerId: input.stripeCustomerId }),
  );
  if (associations.length === 0) return false;
  const association = associations[0];
  if (
    associations.length !== 1 ||
    !association ||
    association.accountId !== input.accountId ||
    association.livemode !== input.livemode
  )
    return yield* Effect.fail(unknownOwnership());
  const owners = yield* tx.all(
    tables.synza_stripe_customer.where({ customerId: association.customerId }),
  );
  if (owners.length !== 1 || owners[0]?.id !== association.id)
    return yield* Effect.fail(unknownOwnership());
  const customers = yield* tx.all(tables.synza_customers.where({ id: association.customerId }));
  if (customers.length > 1) return yield* Effect.fail(unknownOwnership());
  if (!customers[0] || customers[0].removalId === null) return false;
  return true;
});
