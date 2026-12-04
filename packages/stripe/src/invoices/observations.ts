import { Effect } from "effect";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { financialOperationError } from "#billing/error.ts";
import type { StripeCustomerTables } from "#customers/association.ts";
import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { stripeDestination } from "#provider/scope.ts";
import {
  webhookCompletionError,
  webhookStorageError,
  readWebhookClaim,
  markWebhookProcessed,
  type WebhookTables,
  type WebhookProcessingFailure,
} from "#webhooks/inbox.ts";
import { sameWebhookProcessingInput, type WebhookProcessingInput } from "#webhooks/input.ts";

import {
  assertInvoiceRevision,
  invoiceRevision,
  InvoiceObservationChanged,
  readInvoiceProjection,
  sameInvoiceRevision,
  writeInvoiceProjection,
  deleteDraftInvoiceProjection,
  hasCompletedInvoiceDeletion,
  type InvoiceProjection,
  type InvoiceProjectionTables,
} from "./projection.ts";
import { readInvoiceObservation } from "./provider.ts";

export type InvoiceObservationOptions = {
  readonly db: JazzDb;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
  readonly tables: InvoiceProjectionTables &
    Pick<StripeCustomerTables, "synza_customers" | "synza_stripe_customer">;
};
const unknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Invoice observation ownership cannot be established.",
  });

// Refetch changed local observations, not uncertain authority verdicts or
// provider mutations. Keep the original webhook claim and bounded retry count.
export const retryInvoiceObservation = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.retry({
      times: 2,
      while: (error) => error instanceof InvoiceObservationChanged,
    }),
  );

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Observation precedes business verification. A complete verified write inside
// acceptance supersedes this weaker projection of the same invoice.
export const prepareInvoiceObservation = Effect.fnUntraced(function* (
  options: InvoiceObservationOptions,
  input: {
    readonly invoiceId: string;
    readonly stripeCustomerId: string;
    readonly accountId: string;
    readonly livemode: boolean;
    readonly type: string;
  },
) {
  const stripeCustomerId = input.stripeCustomerId;
  const deletion = input.type === "invoice.deleted";
  const original = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const terminal = yield* hasCompletedInvoiceDeletion(
        tx,
        options.tables,
        input.invoiceId,
        input,
      );
      const invoice = yield* readInvoiceProjection(tx, options.tables, input.invoiceId);
      return { terminal, invoice };
    }),
  ).pipe(Effect.mapError(financialOperationError));
  const originalInvoice = original.invoice;
  const stripe = yield* Effect.gen(function* () {
    if (original.terminal || originalInvoice?.$deletedAt || deletion) return undefined;
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
      Effect.mapError(unknown),
    );
    if (destination.accountId !== input.accountId || destination.livemode !== input.livemode)
      return yield* Effect.fail(unknown());
    return stripe;
  });
  const initial = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const associations = yield* tx.all(
        options.tables.synza_stripe_customer.where({
          stripeCustomerId,
        }),
      );
      const association = associations[0];
      if (
        associations.length !== 1 ||
        !association ||
        association.accountId !== input.accountId ||
        association.livemode !== input.livemode
      )
        return yield* Effect.fail(unknown());
      const customers = yield* tx.all(
        options.tables.synza_customers.where({ id: association.customerId }),
      );
      const customer = customers[0];
      if (customers.length !== 1 || !customer || customer.removalId !== null)
        return yield* Effect.fail(unknown());
      const invoice = originalInvoice;
      if (invoice && invoice.customerId !== customer.id) return yield* Effect.fail(unknown());
      return { customer, invoice };
    }),
  ).pipe(Effect.mapError(financialOperationError));
  const expectedRevision = invoiceRevision(initial.invoice);
  const projection = yield* Effect.gen(function* (): Effect.fn.Return<
    InvoiceProjection | undefined,
    SynzaError
  > {
    if (original.terminal || initial.invoice?.$deletedAt || deletion) return undefined;
    if (!stripe) return yield* Effect.fail(unknown());
    return yield* readInvoiceObservation({
      stripe,
      invoiceId: input.invoiceId,
      stripeCustomerId,
      livemode: input.livemode,
    });
  });
  const accept = Effect.fnUntraced(function* <A, E>(
    tx: JazzTransaction,
    business: Effect.Effect<A, E>,
  ) {
    const associations = yield* tx.all(
      options.tables.synza_stripe_customer.where({ stripeCustomerId }),
    );
    if (
      associations.length !== 1 ||
      associations[0]?.customerId !== initial.customer.id ||
      associations[0]?.accountId !== input.accountId ||
      associations[0]?.livemode !== input.livemode
    )
      return yield* Effect.fail(unknown());
    const customers = yield* tx.all(
      options.tables.synza_customers.where({ id: initial.customer.id }),
    );
    if (customers.length !== 1 || customers[0]?.removalId !== null)
      return yield* Effect.fail(unknown());
    yield* assertInvoiceRevision(tx, options.tables, input.invoiceId, expectedRevision);
    const terminal = yield* hasCompletedInvoiceDeletion(tx, options.tables, input.invoiceId, input);
    if (terminal !== original.terminal) return yield* Effect.fail(new InvoiceObservationChanged());
    if (deletion)
      yield* deleteDraftInvoiceProjection(tx, options.tables, {
        invoiceId: input.invoiceId,
        customerRowId: initial.customer.id,
        expectedRevision,
      });
    const result = yield* business;
    // Removal may delete Customer-owned invoice history. Never recreate it.
    if (
      (yield* tx.all(options.tables.synza_customers.where({ id: initial.customer.id }))).length ===
      0
    )
      return result;
    const after = yield* readInvoiceProjection(tx, options.tables, input.invoiceId);
    if (projection && sameInvoiceRevision(invoiceRevision(after), expectedRevision)) {
      yield* writeInvoiceProjection(tx, options.tables, {
        customerRowId: initial.customer.id,
        expectedRevision,
        invoice: projection,
        scope: input,
      });
    }
    return result;
  });
  return { accept };
});

type InvoiceNotificationOptions = Omit<InvoiceObservationOptions, "tables"> & {
  readonly tables: InvoiceObservationOptions["tables"] & WebhookTables;
};

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Business consumers must first exclude an applicable retained upgrade.
export const completeInvoiceObservation = Effect.fnUntraced(function* (
  options: InvoiceNotificationOptions,
  claim: { readonly eventRowId: string; readonly claimId: string },
  input: Extract<WebhookProcessingInput, { kind: "invoice" | "upgrade" }> & {
    readonly invoiceId: string;
  },
  assertObservationOnly?: (tx: JazzTransaction) => Effect.Effect<void, SynzaError | JazzError>,
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const prepared = yield* prepareInvoiceObservation(options, input);
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readWebhookClaim(tx, options.tables, claim);
      if (current.status === "processed") return { changed: false };
      if (!sameWebhookProcessingInput(input, current.processingInput))
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Stored webhook input changed." }),
        );
      if (assertObservationOnly) yield* assertObservationOnly(tx);
      yield* prepared.accept(tx, Effect.void);
      yield* markWebhookProcessed(tx, options.tables, claim.eventRowId);
      return { changed: false };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
});

export const consumeInvoiceObservation = Effect.fnUntraced(function* (
  options: InvoiceNotificationOptions,
  claim: { readonly eventRowId: string; readonly claimId: string },
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const initial = yield* billingTransaction(options.db, (tx) =>
    readWebhookClaim(tx, options.tables, claim),
  ).pipe(Effect.mapError(webhookStorageError));
  if (initial.status === "processed") return { changed: false };
  const input = initial.processingInput;
  if (input.kind !== "invoice")
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Stored invoice observation input is invalid.",
      }),
    );
  return yield* completeInvoiceObservation(options, claim, input);
}, retryInvoiceObservation);
