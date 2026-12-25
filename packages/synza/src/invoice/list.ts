/* Read finalized Invoice summaries for an existing Customer. */
import { Effect } from "effect";

import { defineOperation } from "#api/operation.ts";
import { pageResult, readPage } from "#api/pagination.ts";
import { requireSynzaCustomerId } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";

// @lat: [[invoice#List invoices]]
export const listInvoices = defineOperation(readPage)((
  { db, tables, provider }: BillingContext,
  page,
) => {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const synzaCustomerId = yield* requireSynzaCustomerId(tx, tables, page.customerId);
      const { data, total } = yield* provider.invoices(
        tx,
        synzaCustomerId,
        page.limit,
        page.offset,
      );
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
