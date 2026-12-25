/* Read one Customer's saved payment methods without provider calls. */
import { Effect } from "effect";

import { defineOperation } from "#api/operation.ts";
import { pageResult, readPage } from "#api/pagination.ts";
import { requireSynzaCustomerId } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";

// @lat: [[customer#List payment methods]]
export const listPaymentMethods = defineOperation(readPage)((
  { db, tables, provider }: BillingContext,
  page,
) => {
  const { offset, limit } = page;
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const synzaCustomerId = yield* requireSynzaCustomerId(tx, tables, page.customerId);
      const { data, total } = yield* provider.paymentMethods(tx, synzaCustomerId, limit, offset);
      return pageResult(data, total, page);
    }),
  );
});

export interface PaymentMethodSummary {
  readonly paymentMethodId: string;
  readonly type: string;
  readonly isDefault: boolean;
  readonly cardBrand: string | null;
  readonly cardLast4: string | null;
  readonly cardExpMonth: number | null;
  readonly cardExpYear: number | null;
}
export interface PaymentMethodList extends Effect.Success<ReturnType<typeof listPaymentMethods>> {}
