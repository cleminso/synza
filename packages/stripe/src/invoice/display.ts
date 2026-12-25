/* Decode finalized Stripe snapshots for local display. */
import { Option, Schema } from "effect";

import type { SynzaStripeInvoice } from "#jazz/bindings/jazz.generated.ts";
import { id, paymentUrl, validId } from "#setup/read.ts";

export const finalizedStatuses = ["open", "paid", "void", "uncollectible"] as const;

// @lat: [[invoice#Invoice summaries]]
export function invoiceSnapshot(stripeInvoiceId: string, input: unknown) {
  return Option.flatMapNullishOr(decodeDisplay(input), (invoice) => {
    if (invoice.status === null && !invoice.status_transitions) return;
    const stripeCustomerId = id(invoice.customer);
    if (!validId(stripeCustomerId) || !invoice.currency.trim()) return;
    const createdAt = date(invoice.created);
    const periodStartAt = date(invoice.period_start);
    const periodEndAt = date(invoice.period_end);
    if (!createdAt || !periodStartAt || !periodEndAt) return;
    return {
      stripeCustomerId,
      summary: {
        stripeInvoiceId,
        createdAt,
        periodStartAt,
        periodEndAt,
        currency: invoice.currency,
        totalAmountMinorUnits: BigInt(invoice.total),
        paidAmountMinorUnits: BigInt(invoice.amount_paid),
        remainingAmountMinorUnits: BigInt(invoice.amount_remaining),
        number: invoice.number,
        description: invoice.description,
        hostedUrl: paymentUrl(invoice.hosted_invoice_url),
        status: invoice.status,
      },
    };
  });
}

// @lat: [[invoice#Invoice summaries]]
export function invoiceSummary(
  row: Omit<SynzaStripeInvoice, "id" | "synzaCustomerId" | "observedAt">,
) {
  return {
    invoiceId: row.stripeInvoiceId,
    number: row.number,
    description: row.description,
    hostedUrl: row.hostedUrl,
    status: row.status,
    createdAt: row.createdAt,
    periodStartAt: row.periodStartAt,
    periodEndAt: row.periodEndAt,
    currency: row.currency,
    total: row.totalAmountMinorUnits,
    amountPaid: row.paidAmountMinorUnits,
    amountRemaining: row.remainingAmountMinorUnits,
  };
}

const customer = Schema.Union([Schema.String, Schema.Struct({ id: Schema.String })]);
const displayFields = Schema.Struct({
  customer,
  currency: Schema.String,
  total: Schema.Int,
  amount_paid: Schema.Natural,
  amount_remaining: Schema.Natural,
  created: Schema.Int,
  period_start: Schema.Int,
  period_end: Schema.Int,
  number: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  hosted_invoice_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.NullOr(Schema.Literals(finalizedStatuses)),
  status_transitions: Schema.optionalKey(
    Schema.Struct({
      finalized_at: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000 })),
    }),
  ),
});
const decodeDisplay = Schema.decodeUnknownOption(displayFields);

function date(seconds: number) {
  const value = new Date(seconds * 1000);
  return Number.isNaN(value.getTime()) ? undefined : value;
}
