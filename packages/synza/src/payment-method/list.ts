/* Read one Customer's saved payment methods without provider calls. */
import { Effect } from "effect";

import { pageResult, readPage } from "#api/pagination.ts";
import type { FinancialPage } from "#api/pagination.ts";
import { requireCustomerId } from "#customer/read.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";

// @lat: [[customer#List payment methods]]
export const listPaymentMethods = Effect.fnUntraced(function* (
  { db, tables, provider }: Pick<BillingContext, "db" | "tables" | "provider">,
  raw: FinancialPage,
) {
  const page = yield* readPage(raw);
  const { offset, limit } = page;
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const ownerId = yield* requireCustomerId(tx, tables, page.customerId);
      const methods = yield* provider.paymentMethods(tx, ownerId);
      return pageResult(methods.slice(offset, offset + limit), methods.length, page);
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
