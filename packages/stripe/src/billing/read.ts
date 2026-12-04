import { Effect, Schema } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import type { InvoiceSummary, PaymentMethodSummary, BillingReads } from "synza/billing";
import { SynzaError } from "synza/error";

import { CardSummarySchema } from "#payment-methods/card.ts";
import { makeSubscriptionRead, type SubscriptionReadTables } from "#subscriptions/read.ts";

import { financialOperationError } from "./error.ts";

type InvoiceRow = InvoiceSummary;
type MethodRow = PaymentMethodSummary & { readonly detachedAt: Date | null };

export type BillingReadTables = SubscriptionReadTables & {
  readonly synza_stripe_invoice: {
    where(filter: { customerId: string }): QueryBuilder<InvoiceRow>;
  };
  readonly synza_stripe_payment_method: {
    where(filter: { customerId: string; detachedAt: null }): QueryBuilder<MethodRow>;
  };
};

const invalidObservation = () =>
  new SynzaError({ code: "INTERNAL_ERROR", message: "Stored billing observations are invalid." });

const invoiceSummary = (row: InvoiceRow): InvoiceSummary => {
  return {
    invoiceId: row.invoiceId,
    number: row.number,
    description: row.description,
    hostedUrl: row.hostedUrl,
    createdAt: row.createdAt,
    periodStartAt: row.periodStartAt,
    periodEndAt: row.periodEndAt,
    status: row.status,
    currency: row.currency,
    total: row.total,
    amountPaid: row.amountPaid,
    amountRemaining: row.amountRemaining,
  } satisfies InvoiceSummary;
};

// @lat: [[billingReads#Financial reads]]
// Handles only: the caller owns the transaction and any public pagination.
export function makeBillingReads(tables: BillingReadTables): BillingReads {
  return {
    subscriptions: makeSubscriptionRead(tables),
    invoices: Effect.fnUntraced(function* (tx: JazzTransaction, customerRowId: string) {
      // Default Jazz visibility excludes retained soft-deleted invoice drafts.
      const rows = yield* tx.all(tables.synza_stripe_invoice.where({ customerId: customerRowId }));
      rows.sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          (a.invoiceId < b.invoiceId ? -1 : a.invoiceId > b.invoiceId ? 1 : 0),
      );
      return rows.map(invoiceSummary);
    }, Effect.mapError(financialOperationError)),
    paymentMethods: Effect.fnUntraced(function* (tx: JazzTransaction, customerRowId: string) {
      const rows = yield* tx.all(
        tables.synza_stripe_payment_method.where({
          customerId: customerRowId,
          detachedAt: null,
        }),
      );
      rows.sort((a, b) =>
        a.paymentMethodId < b.paymentMethodId ? -1 : a.paymentMethodId > b.paymentMethodId ? 1 : 0,
      );
      return yield* Effect.forEach(
        rows,
        Effect.fnUntraced(function* (row) {
          const card = yield* Schema.decodeEffect(CardSummarySchema)(row).pipe(
            Effect.mapError(invalidObservation),
          );
          return {
            paymentMethodId: row.paymentMethodId,
            type: card.type,
            cardBrand: card.cardBrand,
            cardLast4: card.cardLast4,
            cardExpMonth: card.cardExpMonth,
            cardExpYear: card.cardExpYear,
          };
        }),
      );
    }, Effect.mapError(financialOperationError)),
  };
}
