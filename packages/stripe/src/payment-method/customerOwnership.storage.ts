import { Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "synza/error";

type Customer = { id: string; removalId: string | null };
type Association = {
  id: string;
  customerId: string;
  stripeCustomerId: string | null;
  paymentDefaultRevision?: string | null | undefined;
};
export type PaymentObservationCustomerTables = {
  synza_customers: TableProxy<Customer, unknown> & {
    where(filter: { id: string }): QueryBuilder<Customer>;
  };
  synza_stripe_customer: TableProxy<
    Association,
    {
      defaultPaymentMethodId?: string | null | undefined;
      paymentDefaultRevision?: string | null | undefined;
      updatedAt?: Date | undefined;
      syncedAt?: Date | null | undefined;
    }
  > & {
    where(filter: { stripeCustomerId: string }): QueryBuilder<Association>;
  };
};

export const paymentObservationUnknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Payment observation ownership or provider evidence is unavailable.",
  });

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Observations cannot create Customers or restore Customer-owned rows during removal.
export const readPaymentObservationCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaymentObservationCustomerTables,
  stripeCustomerId: string,
) {
  const associations = yield* tx.all(tables.synza_stripe_customer.where({ stripeCustomerId }));
  const association = associations[0];
  if (associations.length !== 1 || !association)
    return yield* Effect.fail(paymentObservationUnknown());
  const customers = yield* tx.all(tables.synza_customers.where({ id: association.customerId }));
  if (customers.length !== 1 || customers[0]?.removalId !== null)
    return yield* Effect.fail(paymentObservationUnknown());
  return association;
});

export const samePaymentObservationCustomer = (left: Association, right: Association) =>
  left.id === right.id &&
  left.customerId === right.customerId &&
  left.stripeCustomerId === right.stripeCustomerId;
