import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import { billingTransaction, SynzaError } from "synza/effect";
import type { CheckoutOptions } from "../subscriptions/checkoutPurchase.storage.ts";
import type { PaidPurchaseTables } from "../subscriptions/continuePaidPurchase.ts";
import { prepareSubscriptionReconciliation } from "../subscriptions/reconcileSubscription.ts";
import type { SubscriptionCallbacks } from "../subscriptions/subscribe.command.ts";
import { notifySubscriptionChange } from "../subscriptions/subscriptionCallbacks.ts";
import {
  preparePaymentDefaultObservation, retryPaymentDefaultObservation, type PaymentDefaultTables,
} from "../payment-method/paymentDefaults.ts";
import { sameWebhookProcessingInput } from "./webhook.ts";
import { webhookCompletionError } from "./webhookAcceptance.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  webhookStorageError,
  type WebhookTables,
} from "./webhook.storage.ts";

const unavailableClaim = () =>
  new SynzaError({ code: "CONFLICT", message: "Webhook processing ownership is unavailable." });

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Trusted internal consumer, not ingress or unsigned dispatch. Identities come
// from stored recovery input, never diagnostics or the claimant. The caller
// supplies an accepted claim; the scoped processor owns automatic dispatch.
export const consumeSubscriptionUpdate = Effect.fnUntraced(function* (
  options: Omit<CheckoutOptions, "tables"> & {
    readonly tables: PaidPurchaseTables & WebhookTables & PaymentDefaultTables;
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
  if (processingInput.kind !== "lifecycle")
    return yield* Effect.fail(unavailableClaim());
  const { webhookIdentities } = processingInput;
  const defaults = processingInput.observePaymentDefault
    ? yield* preparePaymentDefaultObservation(options, {
        resource: "subscription", subscriptionId: webhookIdentities.subscriptionId,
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
    yield* notifySubscriptionChange(on, accepted.customerId);
  return { changed: accepted.changed };
}, retryPaymentDefaultObservation);
