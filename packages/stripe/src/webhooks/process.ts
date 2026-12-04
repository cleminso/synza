import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import type { SubscriptionCallbacks } from "synza/subscription";

import { consumeInvoiceObservation } from "#invoices/observations.ts";
import {
  consumePaymentMethodObservation,
  type PaymentMethodObservationTables,
} from "#payment-methods/observations.ts";
import type { PaidPurchaseTables } from "#purchases/sourceState.ts";
import { consumeCheckoutCompleted } from "#purchases/startPaid.ts";
import { consumeUpgradeNotification } from "#purchases/upgrade.ts";
import type { SubscriptionReadTables } from "#subscriptions/read.ts";
import { consumeScheduleNotification } from "#subscriptions/reconcileSchedule.ts";
import { consumeSubscriptionUpdate } from "#subscriptions/reconcileService.ts";
import { consumeInvoicePaid } from "#subscriptions/reconcileService.ts";

import { webhookFailureEvidence, webhookCompletionError, recordWebhookFailure } from "./inbox.ts";
import type { WebhookDiscoveryTables } from "./inbox.ts";
import {
  decodeWebhookEventInput,
  hasValidWebhookState,
  markWebhookProcessed,
  readWebhookClaim,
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
  const stillOwnsClaim = Effect.gen(function* () {
    const rows = yield* options.db
      .all(options.tables.synza_stripe_webhook_event.where({ id: claim.eventRowId }))
      .pipe(Effect.mapError(webhookStorageError));
    const row = rows[0];
    if (rows.length !== 1 || !row || !hasValidWebhookState(row))
      return yield* Effect.fail(
        new SynzaError({
          code: "OUTCOME_UNKNOWN",
          message: "Webhook ownership could not be established.",
        }),
      );
    return row.status === "processing" && row.claimId === claim.claimId;
  });
  const rows = yield* options.db
    .all(options.tables.synza_stripe_webhook_event.where({ id: claim.eventRowId }))
    .pipe(Effect.mapError(webhookStorageError));
  const row = rows[0];
  if (rows.length !== 1 || !row || !hasValidWebhookState(row))
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Claimed webhook input is unavailable.",
      }),
    );
  if (row.status === "processed") return;
  const input = yield* decodeWebhookEventInput(row);
  const consume = consumeClaim(options, claim, input);
  yield* consume.pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        // @lat: [[stripeExecution#Processing and recovery decisions]]
        // Never write failure over uncertain atomic completion. Reentry uses the
        // original event and read-only verification, not a new remote operation.
        const evidence = webhookFailureEvidence(error);
        if (evidence?._tag === "WebhookCompletionUncertain") return;
        if (!(yield* stillOwnsClaim)) return;
        yield* Effect.gen(function* () {
          // Removal can start after dispatch but before consumer acceptance.
          const completed = yield* completeRemovingCustomer(options, claim, input).pipe(
            // Invalid ownership still blocks the receipt; uncertain acceptance must not.
            Effect.catchIf(
              (error) => webhookFailureEvidence(error)?._tag === "WebhookEvidenceUnavailable",
              () => Effect.succeed(false),
            ),
          );
          if (completed) return;
          yield* recordWebhookFailure(options, {
            ...claim,
            failure:
              evidence?._tag === "WebhookEvidenceUnavailable"
                ? "evidence_unavailable"
                : "processing_failed",
          });
        }).pipe(
          Effect.catch((failureError) =>
            Effect.gen(function* () {
              if (webhookFailureEvidence(failureError)?._tag === "WebhookCompletionUncertain")
                return;
              // A reclaim can win after the read above. A confirmed stale token is an
              // event-level conflict, not a failed processor persistence boundary.
              if (
                failureError instanceof SynzaError &&
                failureError.code === "CONFLICT" &&
                !(yield* stillOwnsClaim)
              )
                return;
              return yield* Effect.fail(failureError);
            }),
          ),
        );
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
          return consumePaymentMethodObservation(options, claim);
        case "invoice":
          return consumeInvoiceObservation(options, claim);
        case "upgrade":
          return consumeUpgradeNotification(options, claim);
        case "checkoutCompleted":
          return consumeCheckoutCompleted(options, claim);
        case "invoicePaid":
          return consumeInvoicePaid(options, claim);
        case "schedule":
          return consumeScheduleNotification(options, claim);
        case "lifecycle":
          return consumeSubscriptionUpdate(options, claim);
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
      // These receipts retain terminal facts, even after the Customer is gone.
      if (input.type === "invoice.deleted" || input.type === "payment_method.detached")
        return false;
      if (input.stripeCustomerId === null) return false;
      const associations = yield* tx.all(
        options.tables.synza_stripe_customer.where({ stripeCustomerId: input.stripeCustomerId }),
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
        options.tables.synza_stripe_customer.where({ customerId: association.customerId }),
      );
      if (owners.length !== 1 || owners[0]?.id !== association.id)
        return yield* Effect.fail(unknownOwnership());
      const customers = yield* tx.all(
        options.tables.synza_customers.where({ id: association.customerId }),
      );
      if (customers.length > 1) return yield* Effect.fail(unknownOwnership());
      if (!customers[0] || customers[0].removalId === null) return false;
      yield* markWebhookProcessed(tx, options.tables, claim.eventRowId);
      return true;
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
});
