import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { readCheckoutOwnership } from "#checkout/purchase.storage.ts";
import {
  prepareInvoiceObservation,
  retryInvoiceObservation,
} from "#invoice/observation.service.ts";
import type { PaidPurchaseTables } from "#subscription/paidPurchase.storage.ts";
import type { PurchaseExecutionConfig } from "#subscription/purchaseExecution.model.ts";
import { bindSubscriptionReconciliation } from "#subscription/reconciliation.service.ts";

import { webhookCompletionError } from "./acceptance.ts";
import { sameWebhookProcessingInput } from "./processing.schema.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  webhookStorageError,
  type WebhookTables,
} from "./webhook.storage.ts";

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Original invoice identity selects the existing coverage verifier. It does not
// import current terms, activate upgrades, or project arbitrary invoices.
export const consumeInvoicePaid = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & {
    readonly tables: PaidPurchaseTables & WebhookTables;
  },
  input: {
    readonly eventRowId: string;
    readonly claimId: string;
  },
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const { eventRowId } = input;
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(webhookStorageError));
  const initial = yield* transaction((tx) => readWebhookClaim(tx, options.tables, input));
  if (initial.status === "processed") return { changed: false };
  const { processingInput } = initial;
  if (processingInput.kind !== "invoicePaid")
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Stored webhook does not establish a supported renewal.",
      }),
    );
  const webhookIdentities = processingInput;
  const prepare = yield* bindSubscriptionReconciliation(
    options,
    {
      kind: "coverage",
      operationId: webhookIdentities.operationId,
      invoiceId: processingInput.invoiceId,
    },
    webhookIdentities,
  );
  const removedDirect = yield* transaction((tx) =>
    readCheckoutOwnership(tx, options.tables, webhookIdentities.operationId).pipe(
      Effect.map(
        (state) =>
          state.customer.removalId !== null && state.operation.pendingKind === "createSubscription",
      ),
    ),
  );
  const observation = removedDirect
    ? undefined
    : yield* prepareInvoiceObservation(options, processingInput);
  const accept = yield* prepare;
  // @lat: [[stripeExecution#Processing and recovery decisions]]
  // Replacement, not lease expiry, fences ownership. Recheck immutable input
  // before replay or acceptance; all billing writes share completion's transaction.
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readWebhookClaim(tx, options.tables, input);
      if (current.status === "processed") return { changed: false };
      if (!sameWebhookProcessingInput(processingInput, current.processingInput))
        return yield* Effect.fail(
          new SynzaError({
            code: "CONFLICT",
            message: "Stored webhook input changed.",
          }),
        );
      const result = yield* observation ? observation.accept(tx, accept(tx)) : accept(tx);
      yield* markWebhookProcessed(tx, options.tables, eventRowId);
      return { changed: result.changed };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
}, retryInvoiceObservation);
