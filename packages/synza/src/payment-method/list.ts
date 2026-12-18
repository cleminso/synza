/* Read one Customer's saved payment methods without provider calls. */
import { Effect, Option } from "effect";

import { readPage } from "#api/financialPage.ts";
import type { FinancialPage } from "#api/financialPage.ts";
import { MissingCustomer } from "#customer/delete.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { BillingContext } from "#setup/context.ts";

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

// @lat: [[paymentMethod#List payment methods]]
export const listPaymentMethods = Effect.fnUntraced(function* (
  { db, tables, provider }: BillingContext,
  raw: FinancialPage,
) {
  const { customerId, limit, offset } = yield* readPage(raw);
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const owner = yield* tx.one(tables.synza_customer.where({ customerId }));
      if (Option.isNone(owner)) return yield* new MissingCustomer();
      const methods = yield* provider.paymentMethods(tx, owner.value.id);
      return {
        data: methods.slice(offset, offset + limit),
        limit,
        offset,
        total: methods.length,
        hasMore: offset + limit < methods.length,
      };
    }),
  );
});
