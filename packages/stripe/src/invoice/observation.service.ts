import { DateTime, Effect } from "effect";
import type Stripe from "stripe";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import { billingTransaction, SynzaError } from "synza/effect";
import { makeStripeClient } from "../internal/stripeClient.ts";
import { stripeRequestOptions } from "../internal/stripeRequest.ts";
import type { StripeCustomerTables } from "../customer/customer.storage.ts";
import { stripeDestination } from "../internal/stripeDestination.ts";
import { instant, resourceId } from "../internal/stripeResource.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";
import type { WebhookProcessingInput } from "../webhook/processing.schema.ts";
import { readInvoiceObservation } from "./observation.provider.ts";
import {
  assertInvoiceRevision,
  invoiceRevision,
  InvoiceObservationChanged,
  readInvoiceProjection,
  sameInvoiceRevision,
  writeInvoiceProjection,
  type InvoiceProjection,
  type InvoiceProjectionTables,
} from "./projection.storage.ts";

type DeletedInvoice = NonNullable<
  Extract<WebhookProcessingInput, { kind: "invoice" }>["deletedInvoice"]
>;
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

// Only a changed local observation warrants refetching. Never retry an
// uncertain authority verdict or repeat provider mutations under this policy.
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
    readonly webhookIdentities: {
      readonly stripeCustomerId: string | null;
      readonly accountId: string;
      readonly livemode: boolean;
    };
    readonly deletedInvoice?: DeletedInvoice | null | undefined;
  },
) {
  const originalInvoice = yield* billingTransaction(options.db, (tx) =>
    readInvoiceProjection(tx, options.tables, input.invoiceId),
  ).pipe(Effect.mapError(billingOperationError));
  const { stripeCustomerId, stripe } = yield* Effect.gen(function* () {
    const stripeCustomerId = input.webhookIdentities.stripeCustomerId;
    if (originalInvoice?.$deletedAt || input.deletedInvoice)
      return { stripeCustomerId, stripe: undefined };
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
      Effect.mapError(unknown),
    );
    if (
      destination.accountId !== input.webhookIdentities.accountId ||
      destination.livemode !== input.webhookIdentities.livemode
    )
      return yield* Effect.fail(unknown());
    if (stripeCustomerId === null) {
      // InvoicePayment snapshots may name only the invoice. This read discovers
      // ownership after the revision capture, not settlement or access.
      const invoice = yield* Effect.tryPromise({
        try: () => stripe.invoices.retrieve(input.invoiceId, {}, stripeRequestOptions),
        catch: unknown,
      });
      if (invoice.id !== input.invoiceId || invoice.livemode !== destination.livemode)
        return yield* Effect.fail(unknown());
      return { stripeCustomerId: resourceId(invoice.customer) ?? null, stripe };
    }
    return { stripeCustomerId, stripe };
  });
  const initial = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      if (stripeCustomerId === null) {
        if (!originalInvoice?.$deletedAt) return yield* Effect.fail(unknown());
        const customers = yield* tx.all(
          options.tables.synza_customers.where({ id: originalInvoice.customerId }),
        );
        if (customers.length !== 1 || !customers[0] || customers[0].removalId !== null)
          return yield* Effect.fail(unknown());
        return { customer: customers[0], invoice: originalInvoice };
      }
      const associations = yield* tx.all(
        options.tables.synza_stripe_customer.where({
          stripeCustomerId,
        }),
      );
      const association = associations[0];
      if (associations.length !== 1 || !association) return yield* Effect.fail(unknown());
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
  const now = yield* DateTime.nowAsDate;
  const projection = yield* Effect.gen(function* (): Effect.fn.Return<
    InvoiceProjection | undefined,
    SynzaError
  > {
    if (initial.invoice?.$deletedAt) return undefined;
    if (input.deletedInvoice) {
      const deleted = input.deletedInvoice;
      return yield* Effect.try({
        try: () => ({
          ...deleted,
          invoiceId: input.invoiceId,
          createdAt: new Date(instant(deleted.createdAt)),
          periodStartAt: new Date(instant(deleted.periodStartAt)),
          periodEndAt: new Date(instant(deleted.periodEndAt)),
          status: "draft" as const,
          total: BigInt(deleted.total),
          amountPaid: BigInt(deleted.amountPaid),
          amountRemaining: BigInt(deleted.amountRemaining),
          paymentSummaries: null,
          syncedAt: now,
        }),
        catch: unknown,
      });
    }
    if (!stripe || !stripeCustomerId) return yield* Effect.fail(unknown());
    return yield* readInvoiceObservation({
      stripe,
      invoiceId: input.invoiceId,
      stripeCustomerId,
      livemode: input.webhookIdentities.livemode,
      now,
    });
  });
  const accept = Effect.fnUntraced(function* <A, E>(
    tx: JazzTransaction,
    business: Effect.Effect<A, E>,
  ) {
    if (stripeCustomerId !== null) {
      const associations = yield* tx.all(
        options.tables.synza_stripe_customer.where({ stripeCustomerId }),
      );
      if (associations.length !== 1 || associations[0]?.customerId !== initial.customer.id)
        return yield* Effect.fail(unknown());
    }
    const customers = yield* tx.all(
      options.tables.synza_customers.where({ id: initial.customer.id }),
    );
    if (customers.length !== 1 || customers[0]?.removalId !== null)
      return yield* Effect.fail(unknown());
    yield* assertInvoiceRevision(tx, options.tables, input.invoiceId, expectedRevision);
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
        now,
        ...(input.deletedInvoice ? { deleteDraft: true as const } : {}),
      });
    }
    return result;
  });
  return { accept };
});
