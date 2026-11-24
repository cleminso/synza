import { DateTime, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import { billingTransaction, SynzaError } from "synza/effect";
import type { CheckoutOptions } from "../subscriptions/checkoutPurchase.storage.ts";
import type { PaidPurchaseTables } from "../subscriptions/continuePaidPurchase.ts";
import { prepareSubscriptionReconciliation } from "../subscriptions/reconcileSubscription.ts";
import type { SubscriptionCallbacks } from "../subscriptions/subscribe.command.ts";
import { notifySubscriptionChange } from "../subscriptions/subscriptionCallbacks.ts";
import { sameWebhookProcessingInput } from "./webhook.ts";
import {
  decodeWebhookEventInput,
  hasValidWebhookState,
  webhookStorageError,
  type WebhookTables,
} from "./webhook.storage.ts";

const unavailableClaim = () =>
  new SynzaError({ code: "CONFLICT", message: "Webhook processing ownership is unavailable." });

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Trusted internal consumer, not ingress or unsigned dispatch. Identities come
// from stored recovery input, never diagnostics or the claimant. The caller
// supplies an accepted claim; processor activation is unfinished.
export const consumeSubscriptionUpdate = Effect.fnUntraced(function* (
  options: Omit<CheckoutOptions, "tables"> & {
    readonly tables: PaidPurchaseTables & WebhookTables;
    readonly on?: SubscriptionCallbacks | undefined;
  },
  input: {
    readonly eventRowId: string;
    readonly claimId: string;
  },
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const { eventRowId, claimId } = input;
  const on = options.on ? { ...options.on } : undefined;
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(webhookStorageError));
  const readClaim = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const rows = yield* tx.all(options.tables.synza_stripe_webhook_event.where({ id: eventRowId }));
    const row = rows[0];
    if (
      !eventRowId ||
      !claimId ||
      rows.length !== 1 ||
      !row ||
      row.id !== eventRowId ||
      !hasValidWebhookState(row)
    )
      return yield* Effect.fail(unavailableClaim());
    const processingInput = yield* decodeWebhookEventInput(row);
    const matching = yield* tx.all(
      options.tables.synza_stripe_webhook_event.where({ eventId: row.eventId }),
    );
    if (matching.length !== 1 || matching[0]?.id !== row.id)
      return yield* Effect.fail(unavailableClaim());
    if (row.status === "processed") return { status: "processed" as const, processingInput };
    if (row.status !== "processing" || row.claimId !== claimId)
      return yield* Effect.fail(unavailableClaim());
    return { status: "processing" as const, processingInput };
  });
  const initial = yield* transaction(readClaim);
  if (initial.status === "processed") return { changed: false };
  const { processingInput } = initial;
  const { webhookIdentities } = processingInput;
  const accept = yield* prepareSubscriptionReconciliation(
    options,
    {
      kind: processingInput.kind,
      operationId: webhookIdentities.operationId,
    },
    webhookIdentities,
  );
  const accepted = yield* transaction((tx) =>
    Effect.gen(function* () {
      // Lease expiry alone does not revoke ownership. A replacement token does.
      const current = yield* readClaim(tx);
      // The same claim cannot substitute new input while provider facts are
      // being verified. Compare before either completion replay or billing effects.
      if (!sameWebhookProcessingInput(initial.processingInput, current.processingInput))
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Stored webhook input changed." }),
        );
      if (current.status === "processed") return { changed: false, customerId: null };
      const result = yield* accept(tx);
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
      const now = yield* DateTime.nowAsDate;
      yield* tx.update(options.tables.synza_stripe_webhook_event, eventRowId, {
        status: "processed",
        processedAt: now,
        claimId: null,
        claimedAt: null,
        nextAttemptAt: null,
        blockedReason: null,
        error: null,
        updatedAt: now,
      });
      return { changed: result.changed, customerId: customer.customerId };
    }),
  );
  if (accepted.changed && accepted.customerId !== null)
    yield* notifySubscriptionChange(on, accepted.customerId);
  return { changed: accepted.changed };
});
