import { Deferred, Effect } from "effect";
import { SynzaError } from "synza/effect";
import { consumeSubscriptionUpdate } from "../webhook/consumeSubscriptionUpdate.ts";
import { consumeInvoicePaid } from "../webhook/consumeInvoicePaid.ts";
import { consumeInvoiceObservation } from "../webhook/consumeInvoiceObservation.ts";
import {
  consumePaymentMethodObservation, consumePaymentDefaultObservation,
} from "../webhook/consumePaymentObservation.ts";
import { consumeCheckoutCompleted } from "../webhook/consumeCheckoutCompleted.ts";
import { consumeUpgradeNotification } from "../webhook/consumeUpgradeNotification.ts";
import { consumeScheduleNotification } from "../webhook/consumeScheduleNotification.ts";
import {
  discoverWebhookWork,
  type WebhookDiscoveryTables,
} from "../webhook/discoverWebhookWork.ts";
import { claimWebhookEvent, recordWebhookFailure } from "../webhook/webhookAttempts.ts";
import { WebhookAcceptanceUnknown } from "../webhook/webhookAcceptance.ts";
import {
  decodeWebhookEventInput,
  hasValidWebhookState,
  webhookStorageError,
} from "../webhook/webhook.storage.ts";

// @lat: [[stripeExecution#Processing and recovery decisions]]
export type StripeProcessor<E = SynzaError> = {
  readonly run: Effect.Effect<void, E>;
  readonly ready: Effect.Effect<void, E>;
  // Stop new claims synchronously. Runtime owns the fiber and bounded cleanup.
  readonly stop: () => void;
};

export const makeStripeProcessor = Effect.fnUntraced(function* (
  options: Parameters<typeof consumeSubscriptionUpdate>[0] & {
    readonly tables: WebhookDiscoveryTables &
      Parameters<typeof consumePaymentMethodObservation>[0]["tables"];
  },
): Effect.fn.Return<StripeProcessor> {
  const ready = yield* Deferred.make<void, SynzaError>();
  let stopping = false;
  let started = false;
  const process = Effect.fnUntraced(function* (claim: {
    readonly eventRowId: string;
    readonly claimId: string;
  }) {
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
    if (rows.length !== 1 || !row)
      return yield* Effect.fail(
        new SynzaError({
          code: "OUTCOME_UNKNOWN",
          message: "Claimed webhook input is unavailable.",
        }),
      );
    const input = yield* decodeWebhookEventInput(row);
    const consume =
      input.kind === "paymentMethod"
        ? consumePaymentMethodObservation(options, claim)
        : input.kind === "paymentDefault"
        ? consumePaymentDefaultObservation(options, claim)
        : input.kind === "invoice"
        ? consumeInvoiceObservation(options, claim)
        : input.kind === "upgrade"
        ? consumeUpgradeNotification(options, claim)
        : input.kind === "checkoutCompleted"
          ? consumeCheckoutCompleted(options, claim)
          : input.kind === "invoicePaid"
            ? consumeInvoicePaid(options, claim)
            : input.kind === "schedule"
              ? consumeScheduleNotification(options, claim)
              : consumeSubscriptionUpdate(options, claim);
    yield* consume.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          // @lat: [[stripeExecution#Processing and recovery decisions]]
          // Never write failure over uncertain atomic completion. Reentry uses the
          // original event and read-only verification, not a new remote operation.
          if (error instanceof WebhookAcceptanceUnknown) return;
          if (!(yield* stillOwnsClaim)) return;
          yield* recordWebhookFailure(options, {
            ...claim,
            failure:
              error.code === "OUTCOME_UNKNOWN" ? "evidence_unavailable" : "processing_failed",
          }).pipe(
            Effect.catch((failureError) =>
              Effect.gen(function* () {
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
  const run = Effect.gen(function* () {
    if (started)
      return yield* Effect.fail(
        new SynzaError({
          code: "CONFLICT",
          message: "Stripe processing has already started.",
        }),
      );
    started = true;
    let first = true;
    while (!stopping) {
      const candidates = yield* discoverWebhookWork(options);
      if (first) {
        first = false;
        yield* Deferred.succeed(ready, undefined);
      }
      for (const candidate of candidates) {
        if (stopping) return;
        const claim = yield* claimWebhookEvent(options, { eventRowId: candidate.id });
        if (claim) yield* process(claim);
      }
      if (candidates.length === 0) yield* Effect.sleep("1 second");
    }
  });
  return {
    run,
    ready: Deferred.await(ready),
    stop: () => {
      stopping = true;
    },
  };
});
