/* Decode Stripe invoice ownership separately from optional display fields. */
import { Option, Schema } from "effect";

import { id, paymentUrl } from "#setup/read.ts";

export function invoiceCustomerId(input: unknown) {
  const account = decodeCustomer(input);
  return Option.isSome(account) ? id(account.value.customer) : null;
}

export function invoiceSnapshot(input: unknown) {
  return Option.flatMapNullishOr(decodeDisplay(input), snapshot);
}

const customer = Schema.Union([Schema.String, Schema.Struct({ id: Schema.String })]);
const decodeCustomer = Schema.decodeUnknownOption(Schema.Struct({ customer }));
const displayFields = Schema.Struct({
  id: Schema.String,
  customer,
  currency: Schema.String,
  total: Schema.Int,
  amount_paid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  amount_remaining: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  created: Schema.Int,
  period_start: Schema.Int,
  period_end: Schema.Int,
  number: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  hosted_invoice_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.NullOr(Schema.String),
});
const decodeDisplay = Schema.decodeUnknownOption(displayFields);
type InvoiceDisplay = typeof displayFields.Type;

// @lat: [[invoice#Invoice summaries]]
function snapshot(invoice: InvoiceDisplay) {
  if (!invoice.id.trim() || !invoice.currency.trim()) return;
  const createdAt = date(invoice.created);
  const periodStartAt = date(invoice.period_start);
  const periodEndAt = date(invoice.period_end);
  if (!createdAt || !periodStartAt || !periodEndAt) return;
  return {
    stripeCustomerId: id(invoice.customer),
    summary: {
      stripeInvoiceId: invoice.id,
      createdAt,
      periodStartAt,
      periodEndAt,
      currency: invoice.currency,
      amount: BigInt(invoice.total),
      amountPaid: BigInt(invoice.amount_paid),
      amountRemaining: BigInt(invoice.amount_remaining),
      number: invoice.number,
      description: invoice.description,
      hostedUrl: paymentUrl(invoice.hosted_invoice_url),
      status: invoice.status,
    },
  };
}

export type InvoiceSnapshot = NonNullable<ReturnType<typeof snapshot>>;

function date(seconds: number) {
  const value = new Date(seconds * 1000);
  return Number.isNaN(value.getTime()) ? undefined : value;
}
