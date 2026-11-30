import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import { notifySubscriptionChange, type SubscriptionCallbacks } from "synza/subscription";

import {
  preparePaymentDefaultObservation,
  retryPaymentDefaultObservation,
  type PaymentDefaultTables,
} from "#payment-method/defaultObservation.service.ts";
import { webhookCompletionError } from "#webhook/acceptance.ts";
import { sameWebhookProcessingInput } from "#webhook/processing.schema.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  webhookStorageError,
  type WebhookTables,
} from "#webhook/webhook.storage.ts";

import type { PaidPurchaseTables } from "./paidPurchase.storage.ts";
import type { PurchaseExecutionConfig } from "./purchaseExecution.model.ts";
import { prepareSubscriptionReconciliation } from "./reconciliation.service.ts";
import { makeSubscriptionRead, type SubscriptionReadTables } from "./subscription.query.ts";

const unavailableClaim = () =>
  new SynzaError({ code: "CONFLICT", message: "Webhook processing ownership is unavailable." });

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Trusted internal consumer, not ingress or unsigned dispatch. Identities come
// from stored recovery input, never diagnostics or the claimant. The caller
// supplies an accepted claim; the scoped processor owns automatic dispatch.
export const consumeSubscriptionUpdate = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & {
    readonly tables: PaidPurchaseTables &
      WebhookTables &
      PaymentDefaultTables &
      SubscriptionReadTables;
    readonly on?: SubscriptionCallbacks | undefined;
  },
  input: {
    readonly eventRowId: string;
    readonly claimId: string;
  },
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const { eventRowId } = input;
  const on = options.on ? { ...options.on } : undefined;
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(webhookStorageError));
  const initial = yield* transaction((tx) => readWebhookClaim(tx, options.tables, input));
  if (initial.status === "processed") return { changed: false };
  const { processingInput } = initial;
  if (processingInput.kind !== "lifecycle") return yield* Effect.fail(unavailableClaim());
  const { webhookIdentities } = processingInput;
  const defaults = processingInput.observePaymentDefault
    ? yield* preparePaymentDefaultObservation(options, {
        resource: "subscription",
        subscriptionId: webhookIdentities.subscriptionId,
        webhookIdentities,
      })
    : undefined;
  const accept = yield* prepareSubscriptionReconciliation(
    options,
    {
      kind: processingInput.kind,
      operationId: webhookIdentities.operationId,
    },
    webhookIdentities,
  );
  const accepted = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      // Lease expiry alone does not revoke ownership. A replacement token does.
      const current = yield* readWebhookClaim(tx, options.tables, input);
      // The same claim cannot substitute new input while provider facts are
      // being verified. Compare before either completion replay or billing effects.
      if (!sameWebhookProcessingInput(initial.processingInput, current.processingInput))
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Stored webhook input changed." }),
        );
      if (current.status === "processed") return { changed: false, customerId: null };
      const result = defaults ? yield* defaults.accept(tx, accept(tx)) : yield* accept(tx);
      const operations = yield* tx.all(
        options.tables.synza_stripe_subscription.where({ id: webhookIdentities.operationId }),
      );
      const operation = operations[0];
      if (operations.length !== 1 || !operation) return yield* Effect.fail(unavailableClaim());
      const customers = yield* tx.all(
        options.tables.synza_customers.where({ id: operation.customerId }),
      );
      const customer = customers[0];
      if (customers.length !== 1 || !customer) return yield* Effect.fail(unavailableClaim());
      yield* markWebhookProcessed(tx, options.tables, eventRowId);
      return { changed: result.changed, customerId: customer.customerId };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
  if (accepted.changed && accepted.customerId !== null)
    yield* notifySubscriptionChange(
      { ...options, on, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
      accepted.customerId,
    );
  return { changed: accepted.changed };
}, retryPaymentDefaultObservation);
