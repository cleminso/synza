import { Effect, Schema } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { amount, instant, resourceId, signedAmount } from "#internal/stripeResource.ts";

import type { InvoiceProjection } from "./projection.storage.ts";

const invalidObservation = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish a complete invoice observation.",
  });

function requireObservation(condition: unknown): asserts condition {
  if (!condition) throw invalidObservation();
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
    try: () => options.stripe.invoices.retrieve(options.invoiceId, {}, stripeRequestOptions),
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
  return { ...invoiceFields, status };
});
