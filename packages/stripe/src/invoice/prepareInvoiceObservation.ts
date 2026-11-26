import { DateTime, Effect } from "effect";
import type Stripe from "stripe";
import type { JazzTransaction } from "jazz-tools/effect";
import { billingTransaction, SynzaError } from "synza/effect";
import { customerRequestOptions, customerStripeClient } from "../customers/customerStripeClient.ts";
import type { StripeCustomerTables } from "../customers/customer.storage.ts";
import { stripeDestination } from "../internal/stripeDestination.ts";
import type { CheckoutOptions } from "../subscriptions/checkoutPurchase.storage.ts";
import { resourceId } from "../subscriptions/checkoutPurchase.storage.ts";
import { instant } from "../subscriptions/subscriptionEvidence.ts";
import { publicPurchaseError } from "../subscriptions/purchase.storage.ts";
import type { WebhookProcessingInput } from "../webhook/webhook.ts";
import { readInvoiceObservation } from "./invoiceObservation.ts";
import {
  assertInvoiceRevision,
  invoiceRevision,
  InvoiceObservationChanged,
  readInvoiceProjection,
  sameInvoiceRevision,
  writeInvoiceProjection,
  type InvoiceProjection,
  type InvoiceProjectionTables,
} from "./invoiceProjection.storage.ts";

type DeletedInvoice = NonNullable<
  Extract<WebhookProcessingInput, { kind: "invoice" }>["deletedInvoice"]
>;
export type InvoiceObservationOptions = Omit<CheckoutOptions, "tables"> & {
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
  ).pipe(Effect.mapError(publicPurchaseError));
  let stripeCustomerId = input.webhookIdentities.stripeCustomerId;
  let stripe: Stripe | undefined;
  if (!originalInvoice?.$deletedAt && !input.deletedInvoice) {
    stripe = yield* customerStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, customerRequestOptions).pipe(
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
        try: () => stripe!.invoices.retrieve(input.invoiceId, {}, customerRequestOptions),
        catch: unknown,
      });
      if (invoice.id !== input.invoiceId || invoice.livemode !== destination.livemode)
        return yield* Effect.fail(unknown());
      stripeCustomerId = resourceId(invoice.customer) ?? null;
    }
  }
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
  ).pipe(Effect.mapError(publicPurchaseError));
  const expectedRevision = invoiceRevision(initial.invoice);
  const now = yield* DateTime.nowAsDate;
  let projection: InvoiceProjection | undefined;
  if (!initial.invoice?.$deletedAt) {
    if (input.deletedInvoice) {
      const deleted = input.deletedInvoice;
      projection = yield* Effect.try({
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
    } else {
      if (!stripe || !stripeCustomerId) return yield* Effect.fail(unknown());
      projection = yield* readInvoiceObservation({
        stripe,
        invoiceId: input.invoiceId,
        stripeCustomerId,
        livemode: input.webhookIdentities.livemode,
        now,
      });
    }
  }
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
