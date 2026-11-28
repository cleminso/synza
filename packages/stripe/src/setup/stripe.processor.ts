import { Deferred, Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";
import { SynzaError } from "synza/effect";
import type { SubscriptionCallbacks } from "../../../synza/src/subscription/callbacks.service.ts";
import type { PaidPurchaseTables } from "../subscription/paidPurchase.storage.ts";
import type { PaymentDefaultTables } from "../payment-method/defaultObservation.service.ts";
import type { PaymentMethodObservationTables } from "../payment-method/observation.service.ts";
import { consumeSubscriptionUpdate } from "../subscription/consumeLifecycleNotification.ts";
import { consumeInvoicePaid } from "../webhook/consumeInvoicePaid.ts";
import { consumeInvoiceObservation } from "../invoice/consumeNotification.ts";
import {
  consumePaymentMethodObservation,
  consumePaymentDefaultObservation,
} from "../payment-method/consumeNotification.ts";
import { consumeCheckoutCompleted } from "../checkout/consumeCompletedNotification.ts";
import { consumeUpgradeNotification } from "../subscription/consumeUpgradeNotification.ts";
import { consumeScheduleNotification } from "../subscription/consumeScheduleNotification.ts";
import {
  discoverWebhookWork,
  type WebhookDiscoveryTables,
} from "../webhook/discoverWebhookWork.ts";
import { claimWebhookEvent, recordWebhookFailure } from "../webhook/attempts.ts";
import { WebhookAcceptanceUnknown } from "../webhook/acceptance.ts";
import type { WebhookProcessingInput } from "../webhook/processing.schema.ts";
import {
  decodeWebhookEventInput,
  hasValidWebhookState,
  webhookStorageError,
} from "../webhook/webhook.storage.ts";

// @lat: [[stripeExecution#Processing and recovery decisions]]
export type StripeProcessor<E = SynzaError> = {
  readonly run: Effect.Effect<void, E>;
  readonly ready: Effect.Effect<void, E>;
  // Stop new claims synchronously. Runtime waits for active work to finish.
  readonly stop: () => void;
};

export type StripeProcessorTables = PaidPurchaseTables &
  PaymentDefaultTables &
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
        if (claim) yield* processClaim(options, claim);
      }
      if (candidates.length === 0)
        yield* Effect.raceFirst(Effect.sleep("1 second"), Deferred.await(stopped));
    }
  });
  return {
    run,
    ready: Deferred.await(ready),
    stop: () => {
      stopping = true;
      Deferred.doneUnsafe(stopped, Effect.void);
    },
  };
});

const processClaim = Effect.fnUntraced(function* (options: ProcessorOptions, claim: Claim) {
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
  const consume = consumeClaim(options, claim, input.kind);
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
          failure: error.code === "OUTCOME_UNKNOWN" ? "evidence_unavailable" : "processing_failed",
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

function consumeClaim(
  options: ProcessorOptions,
  claim: Claim,
  kind: WebhookProcessingInput["kind"],
) {
  switch (kind) {
    case "paymentMethod":
      return consumePaymentMethodObservation(options, claim);
    case "paymentDefault":
      return consumePaymentDefaultObservation(options, claim);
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
}
