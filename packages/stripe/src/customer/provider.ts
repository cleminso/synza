/* Bind Stripe Customers to native Customers and coordinate removal. */
import { Data, Effect, Option } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingTransaction } from "synza/provider";
import type { BillingReads, CustomerLink, CustomerProvider } from "synza/provider";

import type { app, SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { StripeContext } from "#setup/context.ts";

import { remove, synchronize } from "./requests.ts";

export function customerProvider({ db, tables, stripe }: StripeContext): CustomerProvider {
  return {
    sync: (customer) => Effect.asVoid(syncCustomer(db, tables, stripe, customer)),
    observations: observations.bind(null, tables),
    readLink: (tx, id) =>
      Effect.map(customerMapping(tx, tables, id), ({ mappingId, stripeCustomerId }) => ({
        mappingId,
        providerId: stripeCustomerId,
      })),
    deleteRemote: (id) => remove(stripe, id),
    removeRecords: (tx, link, purchases) => removeRecords(tx, tables, link, purchases),
  };
}

// @lat: [[stripe#Customer synchronization]]
export const syncCustomer = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: SyncTables,
  client: Stripe,
  customer: SynzaCustomer,
) {
  const { stripeCustomerId } = yield* billingTransaction(db, (tx) =>
    readLink(tx, tables, customer.id),
  );
  return yield* synchronizeAndBind(db, tables, client, customer, stripeCustomerId);
});

// @lat: [[customerLifecycle#Delete acceptance]]
const removeRecords = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CustomerTables,
  { customerId, mappingId, providerId }: CustomerLink,
  purchaseIds: readonly string[],
) {
  const current = yield* customerMapping(tx, tables, customerId);
  if (current.mappingId !== mappingId || current.stripeCustomerId !== providerId)
    return yield* new CustomerMappingConflict();
  const invoices = yield* tx.all(tables.synza_stripe_invoice.where({ customerId }));
  const methods = yield* tx.all(tables.synza_stripe_payment_method.where({ customerId }));
  for (const row of invoices) yield* tx.delete(tables.synza_stripe_invoice, row.id);
  for (const row of methods) yield* tx.delete(tables.synza_stripe_payment_method, row.id);
  if (purchaseIds.length) {
    const purchases = yield* tx.all(
      tables.synza_stripe_purchase.where({ purchaseId: { in: [...purchaseIds] } }),
    );
    for (const row of purchases) yield* tx.delete(tables.synza_stripe_purchase, row.id);
  }
  if (mappingId) {
    const subscriptions = yield* tx.all(
      tables.synza_stripe_subscription.where({ stripeCustomerMappingId: mappingId }),
    );
    for (const row of subscriptions) yield* tx.delete(tables.synza_stripe_subscription, row.id);
    yield* tx.delete(tables.synza_stripe_customer, mappingId);
  }
});

// @lat: [[customer#Customer summaries]]
export const observations = Effect.fnUntraced(function* (
  tables: Pick<CustomerTables, "synza_stripe_subscription" | "synza_stripe_customer">,
  tx: JazzTransaction,
  customerId: string,
  currentAssignmentId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_subscription.where({ currentAssignmentId }));
  if (!rows.length)
    return { billingStatus: null, currentPeriodStart: null, currentPeriodEnd: null };
  const [row] = rows;
  const link = yield* customerMapping(tx, tables, customerId);
  if (
    rows.length !== 1 ||
    !link.stripeCustomerId ||
    link.mappingId !== row.stripeCustomerMappingId ||
    !row.stripeSubscriptionId
  ) {
    return yield* new CustomerMappingConflict();
  }
  const owners = yield* tx.all(
    tables.synza_stripe_subscription.where({ stripeSubscriptionId: row.stripeSubscriptionId }),
  );
  if (owners.length !== 1) return yield* new CustomerMappingConflict();
  return {
    billingStatus: row.status,
    currentPeriodStart: row.stripeSubscriptionItemId ? row.currentPeriodStartAt : null,
    currentPeriodEnd: row.stripeSubscriptionItemId ? row.currentPeriodEndAt : null,
  };
});

// @lat: [[stripe#Customer synchronization]]
export const ensureCustomerLink = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: SyncTables,
  client: Stripe,
  customer: SynzaCustomer,
) {
  const { stripeCustomerId } = yield* billingTransaction(db, (tx) =>
    readLink(tx, tables, customer.id),
  );
  if (stripeCustomerId) return stripeCustomerId;
  return yield* synchronizeAndBind(db, tables, client, customer, null);
});

const synchronizeAndBind = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: SyncTables,
  client: Stripe,
  customer: SynzaCustomer,
  previousId: string | null,
) {
  const customerId = customer.id;
  const stripeCustomerId = yield* synchronize(client, customer, previousId);
  yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readLink(tx, tables, customerId);
      if (current.stripeCustomerId === stripeCustomerId) return;
      if (previousId || current.stripeCustomerId) return yield* new CustomerMappingConflict();
      const owner = yield* tx.one(tables.synza_stripe_customer.where({ stripeCustomerId }));
      if (Option.isSome(owner)) return yield* new CustomerMappingConflict();
      if (current.mappingId) {
        yield* tx.update(tables.synza_stripe_customer, current.mappingId, { stripeCustomerId });
      } else {
        yield* tx.insert(tables.synza_stripe_customer, { customerId, stripeCustomerId });
      }
    }),
  );
  return stripeCustomerId;
});

const readLink = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SyncTables,
  customerId: string,
) {
  const current = yield* tx.one(tables.synza_customer.where({ id: customerId }));
  if (Option.isNone(current)) return yield* new CustomerMappingConflict();
  return yield* customerMapping(tx, tables, customerId);
});

// @lat: [[stripe#Customer synchronization]]
export const customerMapping = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: CustomerMappingTable,
  customerId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_customer.where({ customerId }));
  if (rows.length > 1) return yield* new CustomerMappingConflict();
  const [row] = rows;
  if (!row) return { mappingId: null, stripeCustomerId: null };
  const { stripeCustomerId } = row;
  if (stripeCustomerId !== null) {
    const owners = yield* tx.all(tables.synza_stripe_customer.where({ stripeCustomerId }));
    if (!stripeCustomerId.trim() || owners.length !== 1 || owners[0].id !== row.id)
      return yield* new CustomerMappingConflict();
  }
  return { mappingId: row.id, stripeCustomerId };
});

// @lat: [[webhookProcessing#Delivery verification]]
export const stripeCustomerOwner = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: CustomerMappingTable,
  stripeCustomerId: string,
) {
  const mappings = tables.synza_stripe_customer;
  const owners = yield* tx.all(mappings.where({ stripeCustomerId }).include({ customer: true }));
  if (owners.length > 1) return yield* new CustomerMappingConflict();
  const [owner] = owners;
  if (!owner?.customer) return Option.none();
  const { customerId } = owner;
  const links = yield* tx.all(mappings.where({ customerId }));
  if (links.length !== 1 || links[0].id !== owner.id) return yield* new CustomerMappingConflict();
  return Option.some({ customerId, stripeCustomerId, mappingId: owner.id });
});

class CustomerMappingConflict extends Data.TaggedError("CustomerMappingConflict") {}
type CustomerMappingTable = Pick<typeof app, "synza_stripe_customer">;
export type SyncTables = Pick<typeof app, "synza_customer" | "synza_stripe_customer">;
type CustomerTables = SyncTables &
  Pick<
    typeof app,
    | "synza_stripe_subscription"
    | "synza_stripe_purchase"
    | "synza_stripe_invoice"
    | "synza_stripe_payment_method"
  >;
