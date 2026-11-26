import { Effect, Schema } from "effect";
import type Stripe from "stripe";
import { SynzaError } from "synza/effect";
import { catalogRequestOptions } from "../internal/stripeRequest.ts";
import type { PaymentSummary } from "../jazz/stripe.payloads.ts";
import { resourceId } from "../subscriptions/checkoutPurchase.storage.ts";
import {
  amount,
  completeList,
  instant,
  signedAmount,
} from "../subscriptions/subscriptionEvidence.ts";
import type { InvoiceProjection } from "./invoiceProjection.storage.ts";

const invalidObservation = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish a complete invoice observation.",
  });

function requireObservation(condition: unknown): asserts condition {
  if (!condition) throw invalidObservation();
}

function paymentSummary(
  allocation: Stripe.InvoicePayment,
  invoice: Stripe.Invoice,
): PaymentSummary {
  requireObservation(
    resourceId(allocation.invoice) === invoice.id &&
      allocation.livemode === invoice.livemode &&
      allocation.currency === invoice.currency &&
      (allocation.status === "open" ||
        allocation.status === "paid" ||
        allocation.status === "canceled"),
  );
  const paymentType = allocation.payment.type;
  requireObservation(
    paymentType === "payment_intent" ||
      paymentType === "charge" ||
      paymentType === "payment_record",
  );
  const paymentId = resourceId(
    paymentType === "payment_intent"
      ? allocation.payment.payment_intent
      : paymentType === "charge"
        ? allocation.payment.charge
        : allocation.payment.payment_record,
  );
  requireObservation(typeof paymentId === "string" && paymentId.length > 0);
  // @lat: [[stripeSchema#Stripe tables#Invoice payment summaries]]
  // Stripe reports an allocated amount only after the allocation is paid.
  requireObservation(
    allocation.status === "paid"
      ? allocation.amount_paid !== null
      : allocation.amount_paid === null,
  );
  return {
    invoicePaymentId: allocation.id,
    paymentType,
    paymentId,
    status: allocation.status,
    amountPaid: allocation.amount_paid === null ? null : amount(allocation.amount_paid).toString(),
  };
}

// @lat: [[stripeNotifications#Notifications and reconciliation#Agreed rule]]
// This projection records provider facts, not qualifying settlement or accepted access.
export const readInvoiceObservation = Effect.fnUntraced(function* (options: {
  readonly stripe: Stripe;
  readonly invoiceId: string;
  readonly stripeCustomerId: string;
  readonly livemode: boolean;
  readonly now: Date;
}): Effect.fn.Return<InvoiceProjection, SynzaError> {
  yield* Effect.try({
    try: () => {
      requireObservation(
        typeof options.invoiceId === "string" &&
          options.invoiceId.length > 0 &&
          typeof options.stripeCustomerId === "string" &&
          options.stripeCustomerId.length > 0 &&
          typeof options.livemode === "boolean" &&
          Number.isFinite(options.now.getTime()),
      );
    },
    catch: invalidObservation,
  });
  const invoice = yield* Effect.tryPromise({
    try: () => options.stripe.invoices.retrieve(options.invoiceId, {}, catalogRequestOptions),
    catch: invalidObservation,
  });
  const invoiceFields = yield* Effect.try({
    try: () => {
      requireObservation(
        invoice.id === options.invoiceId &&
          resourceId(invoice.customer) === options.stripeCustomerId &&
          invoice.livemode === options.livemode &&
          typeof invoice.currency === "string" &&
          /^[a-z]{3}$/.test(invoice.currency),
      );
      for (const value of [
        invoice.number,
        invoice.description,
        invoice.hosted_invoice_url ?? null,
      ]) {
        requireObservation(value === null || typeof value === "string");
      }
      return {
        invoiceId: invoice.id,
        number: invoice.number,
        description: invoice.description,
        hostedUrl: invoice.hosted_invoice_url ?? null,
        createdAt: new Date(instant(invoice.created)),
        periodStartAt: new Date(instant(invoice.period_start)),
        periodEndAt: new Date(instant(invoice.period_end)),
        status: invoice.status,
        currency: invoice.currency,
        total: signedAmount(invoice.total),
        amountPaid: amount(invoice.amount_paid),
        amountRemaining: amount(invoice.amount_remaining),
        syncedAt: new Date(options.now.getTime()),
      };
    },
    catch: invalidObservation,
  });
  const status = yield* Schema.decodeUnknownEffect(
    Schema.NullOr(Schema.Literals(["draft", "open", "paid", "uncollectible", "void"])),
  )(invoiceFields.status).pipe(Effect.mapError(invalidObservation));
  // Native SDK iteration follows all pages and rejects repeated allocation IDs.
  const allocations = yield* Effect.tryPromise({
    try: () =>
      completeList(
        options.stripe.invoicePayments.list(
          { invoice: invoice.id, limit: 100 },
          catalogRequestOptions,
        ),
      ),
    catch: invalidObservation,
  });
  const paymentSummaries = yield* Effect.try({
    try: () => allocations.map((allocation) => paymentSummary(allocation, invoice)),
    catch: invalidObservation,
  });
  return { ...invoiceFields, status, paymentSummaries };
});
