import { Effect } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import {
  amount,
  completeEmbeddedListEffect,
  instant,
  resourceId,
  signedAmount,
} from "#provider/resources.ts";

import type { InvoiceProjection } from "./projection.ts";

const invalidObservation = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish a complete invoice observation.",
  });

function requireObservation(condition: unknown): asserts condition {
  if (!condition) throw invalidObservation();
}

export const readInvoiceResource = (
  stripe: Stripe,
  invoiceId: string,
): Effect.Effect<Stripe.Invoice, SynzaError> =>
  Effect.tryPromise({
    try: () => stripe.invoices.retrieve(invoiceId, {}, stripeRequestOptions),
    catch: invalidObservation,
  });

// @lat: [[stripe#Payment coverage evidence]]
// Complete the supplied invoice's lines without retrieving that invoice again.
export const readInvoiceLines = (
  stripe: Stripe,
  invoiceId: string,
  invoice: Stripe.Invoice,
): Effect.Effect<Stripe.InvoiceLineItem[], SynzaError> =>
  completeEmbeddedListEffect(
    invoice.lines,
    (line) =>
      line.invoice !== undefined &&
      line.livemode !== undefined &&
      line.currency !== undefined &&
      line.quantity !== undefined &&
      line.parent !== undefined &&
      line.pricing !== undefined &&
      line.period?.start !== undefined &&
      line.period.end !== undefined,
    (startingAfter) =>
      stripe.invoices.listLineItems(
        invoiceId,
        { limit: 100, ...(startingAfter === undefined ? {} : { starting_after: startingAfter }) },
        stripeRequestOptions,
      ),
  );

// @lat: [[stripeNotifications#Notifications and reconciliation#Agreed rule]]
// This projection records provider facts, not qualifying settlement or accepted access.
export function verifyInvoiceObservation(options: {
  readonly invoice: Stripe.Invoice;
  readonly invoiceId: string;
  readonly stripeCustomerId: string;
  readonly livemode: boolean;
}): InvoiceProjection {
  requireObservation(
    typeof options.invoiceId === "string" &&
      options.invoiceId.length > 0 &&
      typeof options.stripeCustomerId === "string" &&
      options.stripeCustomerId.length > 0 &&
      typeof options.livemode === "boolean",
  );
  const { invoice } = options;
  requireObservation(
    invoice.id === options.invoiceId &&
      resourceId(invoice.customer) === options.stripeCustomerId &&
      invoice.livemode === options.livemode &&
      typeof invoice.currency === "string" &&
      /^[a-z]{3}$/.test(invoice.currency),
  );
  for (const value of [invoice.number, invoice.description, invoice.hosted_invoice_url ?? null]) {
    requireObservation(value === null || typeof value === "string");
  }
  const status = (() => {
    switch (invoice.status) {
      case null:
        return null;
      case "draft":
        return "draft" as const;
      case "open":
        return "open" as const;
      case "paid":
        return "paid" as const;
      case "uncollectible":
        return "uncollectible" as const;
      case "void":
        return "void" as const;
      default:
        throw invalidObservation();
    }
  })();
  return {
    invoiceId: invoice.id,
    number: invoice.number,
    description: invoice.description,
    hostedUrl: invoice.hosted_invoice_url ?? null,
    createdAt: new Date(instant(invoice.created)),
    periodStartAt: new Date(instant(invoice.period_start)),
    periodEndAt: new Date(instant(invoice.period_end)),
    status,
    currency: invoice.currency,
    total: signedAmount(invoice.total),
    amountPaid: amount(invoice.amount_paid),
    amountRemaining: amount(invoice.amount_remaining),
  };
}
