import { Deferred, Effect, Exit } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import type { SubscriptionCallbacks } from "synza/subscription";

import { consumeCheckoutCompleted } from "#checkout/consumeCompletedNotification.ts";
import { consumeInvoiceObservation } from "#invoice/consumeNotification.ts";
import { consumePaymentMethodObservation } from "#payment-method/consumeNotification.ts";
import type { PaymentMethodObservationTables } from "#payment-method/observation.service.ts";
import { consumeSubscriptionUpdate } from "#subscription/consumeLifecycleNotification.ts";
import { consumeScheduleNotification } from "#subscription/consumeScheduleNotification.ts";
import { consumeUpgradeNotification } from "#subscription/consumeUpgradeNotification.ts";
import type { PaidPurchaseTables } from "#subscription/paidPurchase.storage.ts";
import type { SubscriptionReadTables } from "#subscription/subscription.query.ts";
import { WebhookAcceptanceUnknown, webhookCompletionError } from "#webhook/acceptance.ts";
import { claimWebhookEvent, recordWebhookFailure } from "#webhook/attempts.ts";
import { consumeInvoicePaid } from "#webhook/consumeInvoicePaid.ts";
import { discoverWebhookWork, type WebhookDiscoveryTables } from "#webhook/discoverWebhookWork.ts";
import {
  sameWebhookProcessingInput,
  type WebhookProcessingInput,
} from "#webhook/processing.schema.ts";
import {
  decodeWebhookEventInput,
  hasValidWebhookState,
  markWebhookProcessed,
  readWebhookClaim,
  webhookStorageError,
} from "#webhook/webhook.storage.ts";

// @lat: [[stripeExecution#Processing and recovery decisions]]
export type StripeProcessor<E = SynzaError> = {
  readonly run: Effect.Effect<void, E>;
  readonly ready: Effect.Effect<void, E>;
  readonly isAvailable?: (() => boolean) | undefined;
  // Stop new claims synchronously. Runtime waits for active work to finish.
  readonly stop: () => void;
};

export type StripeProcessorTables = PaidPurchaseTables &
  SubscriptionReadTables &
  PaymentMethodObservationTables &
  WebhookDiscoveryTables;

type ProcessorOptions = {
  readonly db: JazzDb;
  readonly tables: StripeProcessorTables;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
  readonly on?: SubscriptionCallbacks | undefined;
};
type Claim = { readonly eventRowId: string; readonly claimId: string };

export const makeStripeProcessor = Effect.fnUntraced(function* (
  options: ProcessorOptions,
): Effect.fn.Return<StripeProcessor> {
  const ready = yield* Deferred.make<void, SynzaError>();
  const stopped = yield* Deferred.make<void>();
  let stopping = false;
  let started = false;
  let available = false;
  const run = Effect.gen(function* () {
    if (started)
      return yield* Effect.fail(
        new SynzaError({
          code: "CONFLICT",
          message: "Stripe processing has already started.",
        }),
      );
    started = true;
    // Keep duplicate rejection outside this owner's finalizer.
    return yield* Effect.gen(function* () {
      let first = true;
      let failedScans = 0;
      while (!stopping) {
        const scan = yield* discoverWebhookWork(options).pipe(Effect.exit);
        if (Exit.isFailure(scan)) {
          available = false;
          // @lat: [[stripeExecution#Processing and recovery decisions]]
          // Retry only the two read-only discovery queries, never claims or processing.
          // Startup is finite; a running instance keeps probing without replaying work.
          failedScans++;
          const reason = scan.cause.reasons[0];
          if (
            scan.cause.reasons.length !== 1 ||
            reason?._tag !== "Fail" ||
            !(reason.error instanceof JazzError) ||
            reason.error.operation !== "all" ||
            (first && failedScans >= 5)
          )
            return yield* scan.pipe(Effect.mapError(webhookStorageError));
          if (failedScans === 5)
            yield* Effect.logError(
              "Billing discovery remains unavailable; read-only recovery continues.",
            );
          yield* Effect.raceFirst(
            Effect.sleep(1_000 * 2 ** Math.min(failedScans - 1, 3)),
            Deferred.await(stopped),
          );
          continue;
        }
        if (stopping) return;
        failedScans = 0;
        available = true;
        if (first) {
          first = false;
          yield* Deferred.succeed(ready, undefined);
        }
        for (const candidate of scan.value) {
          if (stopping) return;
          const claim = yield* claimWebhookEvent(options, { eventRowId: candidate.id });
          if (claim) yield* processWebhookClaim(options, claim);
        }
        if (scan.value.length === 0)
          yield* Effect.raceFirst(Effect.sleep("1 second"), Deferred.await(stopped));
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          available = false;
        }),
      ),
    );
  });
  return {
    run,
    ready: Deferred.await(ready),
    isAvailable: () => available,
    stop: () => {
      stopping = true;
      available = false;
      Deferred.doneUnsafe(stopped, Effect.void);
    },
  };
});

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
        if (error instanceof WebhookAcceptanceUnknown) return;
        if (!(yield* stillOwnsClaim)) return;
        yield* Effect.gen(function* () {
          // Removal can start after dispatch but before consumer acceptance.
          const completed = yield* completeRemovingCustomer(options, claim, input).pipe(
            // Invalid ownership still blocks the receipt; uncertain acceptance must not.
            Effect.catchIf(
              (error) =>
                error.code === "OUTCOME_UNKNOWN" && !(error instanceof WebhookAcceptanceUnknown),
              () => Effect.succeed(false),
            ),
          );
          if (completed) return;
          yield* recordWebhookFailure(options, {
            ...claim,
            failure:
              error.code === "OUTCOME_UNKNOWN" ? "evidence_unavailable" : "processing_failed",
          });
        }).pipe(
          Effect.catch((failureError) =>
            Effect.gen(function* () {
              if (failureError instanceof WebhookAcceptanceUnknown) return;
              // A reclaim can win after the read above. A confirmed stale token is an
              // event-level conflict, not a failed processor persistence boundary.
              if (failureError.code === "CONFLICT" && !(yield* stillOwnsClaim)) return;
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
