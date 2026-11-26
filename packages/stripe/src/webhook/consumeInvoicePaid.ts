import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import { billingTransaction, SynzaError } from "synza/effect";
import {
  prepareInvoiceObservation,
  retryInvoiceObservation,
} from "../invoice/observation.service.ts";
import type { CheckoutOptions } from "../checkout/purchase.storage.ts";
import type { PaidPurchaseTables } from "../subscription/paidPurchase.service.ts";
import { prepareSubscriptionReconciliation } from "../subscription/reconciliation.service.ts";
import { sameWebhookProcessingInput } from "./processing.schema.ts";
import { webhookCompletionError } from "./acceptance.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  webhookStorageError,
  type WebhookTables,
} from "./webhook.storage.ts";

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Trusted stored history selects the existing coverage verifier. It does not
// import current terms, activate upgrades, or project arbitrary invoices.
export const consumeInvoicePaid = Effect.fnUntraced(function* (
  options: Omit<CheckoutOptions, "tables"> & {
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
  const { processingInput } = initial;
  if (processingInput.kind !== "invoicePaid" || processingInput.lines.length !== 1)
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Stored webhook does not establish a supported renewal.",
      }),
    );
  if (initial.status === "processed") return { changed: false };
  const { webhookIdentities } = processingInput;
  const line = processingInput.lines[0]!;
  let observation: Effect.Success<ReturnType<typeof prepareInvoiceObservation>> | undefined;
  const accept = yield* prepareSubscriptionReconciliation(
    options,
    {
      kind: "coverage",
      operationId: webhookIdentities.operationId,
      invoiceId: processingInput.invoiceId,
      subscriptionItemId: line.subscriptionItemId,
      periodStartsAt: line.periodStartsAt,
      periodEndsAt: line.periodEndsAt,
    },
    webhookIdentities,
    Effect.gen(function* () {
      observation = yield* prepareInvoiceObservation(options, processingInput);
    }),
  );
  if (!observation)
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Invoice observation preparation is unavailable.",
      }),
    );
  const preparedObservation = observation;
  // @lat: [[stripeExecution#Processing and recovery decisions]]
  // Replacement, not lease expiry, fences ownership. Recheck immutable input
  // before replay or acceptance; all billing writes share completion's transaction.
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readWebhookClaim(tx, options.tables, input);
      if (!sameWebhookProcessingInput(processingInput, current.processingInput))
        return yield* Effect.fail(
          new SynzaError({
            code: "CONFLICT",
            message: "Stored webhook input changed.",
          }),
        );
      if (current.status === "processed") return { changed: false };
      const result = yield* preparedObservation.accept(tx, accept(tx));
      yield* markWebhookProcessed(tx, options.tables, eventRowId);
      return { changed: result.changed };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
}, retryInvoiceObservation);
