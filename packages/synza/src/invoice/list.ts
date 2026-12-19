/* Read finalized Invoice summaries for an existing Customer. */
import { Effect } from "effect";

import { pageResult, readPage } from "#api/pagination.ts";
import type { FinancialPage } from "#api/pagination.ts";
import { requireCustomerId } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";

// @lat: [[invoice#List invoices]]
export const listInvoices = Effect.fnUntraced(function* (
  { db, tables, provider }: Pick<BillingContext, "db" | "tables" | "provider">,
  raw: FinancialPage,
) {
  const page = yield* readPage(raw);
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const ownerId = yield* requireCustomerId(tx, tables, page.customerId);
      const { data, total } = yield* provider.invoices(tx, ownerId, page.limit, page.offset);
      return pageResult(data, total, page);
    }),
  );
});

export interface InvoiceSummary {
  readonly invoiceId: string;
  readonly number: string | null;
  readonly description: string | null;
  readonly hostedUrl: string | null;
  readonly status: string | null;
  readonly createdAt: Date;
  readonly periodStartAt: Date;
  readonly periodEndAt: Date;
  readonly currency: string;
  readonly total: bigint;
  readonly amountPaid: bigint;
  readonly amountRemaining: bigint;
}

export interface InvoiceList extends Effect.Success<ReturnType<typeof listInvoices>> {}
