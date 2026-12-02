import { Effect } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import type { StripeCustomerTables } from "#customer/customer.storage.ts";
import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeDestination } from "#internal/stripeDestination.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";

import { readInvoiceObservation } from "./observation.provider.ts";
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
} from "./projection.storage.ts";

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
  ).pipe(Effect.mapError(billingOperationError));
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
  ).pipe(Effect.mapError(billingOperationError));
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
