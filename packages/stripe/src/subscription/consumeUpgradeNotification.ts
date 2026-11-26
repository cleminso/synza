import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import { billingTransaction, CustomerError, PurchaseError, SynzaError } from "synza/effect";
import {
  prepareInvoiceObservation,
  retryInvoiceObservation,
} from "../invoice/observation.service.ts";
import { prepareStripeCustomerRemoval } from "../customer/removeStripeCustomer.command.ts";
import { prepareUpgradeReconciliation } from "./upgradePurchase.service.ts";
import { stripeOperationError } from "../internal/stripeError.ts";
import type { CheckoutOptions } from "../checkout/purchase.storage.ts";
import type { PaidPurchaseTables } from "./paidPurchase.service.ts";
import type { SubscriptionCallbacks } from "./subscribe.command.ts";
import { notifySubscriptionChange } from "./callbacks.service.ts";
import { sameWebhookProcessingInput } from "../webhook/processing.schema.ts";
import { webhookCompletionError } from "../webhook/acceptance.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  type WebhookTables,
} from "../webhook/webhook.storage.ts";
import { completeInvoiceObservation } from "../invoice/consumeNotification.ts";
import { readUpgradeNotificationBinding as readBinding } from "./upgradeNotificationBinding.ts";

type Options = Omit<CheckoutOptions, "tables"> & {
  readonly tables: PaidPurchaseTables & WebhookTables;
  readonly on?: SubscriptionCallbacks | undefined;
};
const unknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "The original upgrade notification cannot be established.",
  });

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Both delivery families recover the same frozen upgrade. Receipt ownership
// cannot authorize a second Subscription update or restore cleared future intent.
export const consumeUpgradeNotification = Effect.fnUntraced(function* (
  options: Options,
  claim: { readonly eventRowId: string; readonly claimId: string },
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(stripeOperationError));
  const initial = yield* transaction((tx) => readWebhookClaim(tx, options.tables, claim));
  if (initial.status === "processed") return { changed: false };
  const input = initial.processingInput;
  if (input.kind !== "upgrade")
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The upgrade claim is unavailable." }),
    );
  const binding = yield* transaction((tx) => readBinding(tx, options, input));
  if (!binding) {
    if (input.invoiceId === null) return yield* Effect.fail(unknown());
    return yield* completeInvoiceObservation(
      options,
      claim,
      { ...input, invoiceId: input.invoiceId },
      (tx) =>
        Effect.gen(function* () {
          if (yield* readBinding(tx, options, input))
            return yield* Effect.fail(
              new SynzaError({
                code: "CONFLICT",
                message: "Invoice reconciliation applicability changed.",
              }),
            );
        }),
    );
  }
  const removalId = binding.customer.removalId;
  let observation: Effect.Success<ReturnType<typeof prepareInvoiceObservation>> | undefined;
  const prepareObservation = Effect.gen(function* () {
    if (removalId === null && input.invoiceId !== null)
      observation = yield* prepareInvoiceObservation(options, {
        ...input,
        invoiceId: input.invoiceId,
      });
  });
  const cleanup =
    removalId !== null
      ? yield* prepareStripeCustomerRemoval(options, binding.customer.id, removalId).pipe(
          Effect.mapError(stripeOperationError),
        )
      : undefined;
  const prepared =
    cleanup ||
    binding.operation.outcome === "accepted" ||
    binding.operation.outcome === "terminalUnpaid"
      ? undefined
      : yield* prepareUpgradeReconciliation(
          options,
          binding.operation.id,
          input,
          prepareObservation,
        );
  if (!prepared && !cleanup) yield* prepareObservation;
  const accepted = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const currentClaim = yield* readWebhookClaim(tx, options.tables, claim);
      if (!sameWebhookProcessingInput(input, currentClaim.processingInput))
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Stored webhook input changed." }),
        );
      if (currentClaim.status === "processed") return { changed: false };
      const current = yield* readBinding(tx, options, input);
      if (
        !current ||
        current.operation.id !== binding.operation.id ||
        current.customer.id !== binding.customer.id ||
        current.customer.removalId !== removalId
      )
        return yield* Effect.fail(unknown());
      const business = Effect.gen(function* () {
        let changed = false;
        if (cleanup) {
          yield* cleanup(tx);
        } else if (prepared) {
          const accepted = yield* prepared.accept(tx);
          changed = accepted.changed;
        }
        return { changed };
      }).pipe(
        Effect.mapError((error) =>
          error instanceof CustomerError || error instanceof PurchaseError
            ? new SynzaError(error)
            : error,
        ),
      );
      const result = observation ? yield* observation.accept(tx, business) : yield* business;
      yield* markWebhookProcessed(tx, options.tables, claim.eventRowId);
      return result;
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
  if (accepted.changed) yield* notifySubscriptionChange(options.on, binding.customer.customerId);
  return accepted;
}, retryInvoiceObservation);
