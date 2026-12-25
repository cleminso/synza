/* Bind Stripe Customers to native Customers and coordinate removal. */
import { Data, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "synza/provider";
import type { BillingReads, CustomerAssociation, CustomerProvider } from "synza/provider";

import type { app, SynzaCustomer, SynzaStripeCustomer } from "#jazz/bindings/jazz.generated.ts";
import { openSetup, setDefault } from "#payment-method/management.ts";
import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";

import { openPortal, remove, synchronize } from "./requests.ts";

export function customerProvider(ctx: Pick<StripeContext, "db" | "tables" | "stripe">) {
  const { tables, stripe } = ctx;
  return {
    openPortal: (stripeCustomerId, returnUrl) => openPortal(stripe, stripeCustomerId, returnUrl),
    preparePaymentMethod: (stripeCustomerId, destinations) =>
      openSetup(stripe, stripeCustomerId, destinations),
    setDefaultPaymentMethod: (stripeCustomerId, method) =>
      setDefault(stripe, stripeCustomerId, method),
    associate: (customer) => createAndBind(ctx, customer),
    sync: (customer) => syncCustomer(ctx, customer),
    readAssociation: (tx, synzaCustomerId) => customerMapping(tx, tables, synzaCustomerId),
    deleteRemote: (stripeCustomerId) => remove(stripe, stripeCustomerId),
    removeRecords: (tx, synzaCustomerId, association, purchases) =>
      removeRecords(tx, tables, synzaCustomerId, association, purchases),
  } satisfies CustomerProvider<StripeFailure>;
}

// @lat: [[stripe#Customer synchronization]]
export const syncCustomer = Effect.fnUntraced(function* (
  ctx: SyncContext,
  customer: SynzaCustomer,
) {
  const { db, tables, stripe } = ctx;
  const association = yield* billingTransaction(db, (tx) =>
    liveCustomerMapping(tx, tables, customer.id),
  );
  if (Option.isSome(association)) {
    yield* synchronize(stripe, customer, association.value.providerCustomerId);
  } else {
    yield* createAndBind(ctx, customer);
  }
});

// @lat: [[customerLifecycle#Delete acceptance]]
const removeRecords = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CustomerTables,
  synzaCustomerId: string,
  association: Option.Option<CustomerAssociation>,
  purchaseIds: readonly string[],
) {
  if (Option.isSome(association)) {
    const current = yield* customerMapping(tx, tables, synzaCustomerId);
    if (!Option.contains(current, association.value))
      return yield* new CustomerMappingConflict({
        reason: "AssociationChanged",
        synzaCustomerId,
        mappingId: association.value.mappingId,
      });
  }
  const invoices = yield* tx.all(
    tables.synza_stripe_invoice.where({ synzaCustomerId }).select("id"),
  );
  const methods = yield* tx.all(
    tables.synza_stripe_payment_method.where({ synzaCustomerId }).select("id"),
  );
  for (const row of invoices) yield* tx.delete(tables.synza_stripe_invoice, row.id);
  for (const row of methods) yield* tx.delete(tables.synza_stripe_payment_method, row.id);
  if (purchaseIds.length) {
    const purchases = yield* tx.all(
      tables.synza_stripe_purchase.where({ purchaseId: { in: [...purchaseIds] } }).select("id"),
    );
    for (const row of purchases) yield* tx.delete(tables.synza_stripe_purchase, row.id);
  }
  if (Option.isSome(association)) {
    const { mappingId } = association.value;
    const subscriptions = yield* tx.all(
      tables.synza_stripe_subscription.where({ stripeCustomerMappingId: mappingId }).select("id"),
    );
    for (const row of subscriptions) yield* tx.delete(tables.synza_stripe_subscription, row.id);
    yield* tx.delete(tables.synza_stripe_customer, mappingId);
  }
});

// @lat: [[customerLifecycle#Provider association]]
export const createAndBind = Effect.fnUntraced(function* (
  { db, tables, stripe }: SyncContext,
  customer: SynzaCustomer,
) {
  const synzaCustomerId = customer.id;
  const stripeCustomerId = yield* synchronize(stripe, customer, null);
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const current = yield* liveCustomerMapping(tx, tables, synzaCustomerId);
      if (Option.isSome(current)) {
        if (current.value.providerCustomerId === stripeCustomerId) return current.value;
        return yield* new CustomerMappingConflict({
          reason: "DifferentStripeCustomer",
          synzaCustomerId,
          mappingId: current.value.mappingId,
        });
      }
      const owner = yield* tx.one(
        tables.synza_stripe_customer.where({ stripeCustomerId }).select("id"),
      );
      if (Option.isSome(owner))
        return yield* new CustomerMappingConflict({
          reason: "StripeCustomerAlreadyOwned",
          synzaCustomerId,
          mappingId: owner.value.id,
        });
      const mapping = yield* tx.insert(tables.synza_stripe_customer, {
        synzaCustomerId,
        stripeCustomerId,
      });
      return { mappingId: mapping.id, providerCustomerId: stripeCustomerId };
    }),
  );
});

const liveCustomerMapping = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SyncTables,
  synzaCustomerId: string,
) {
  const current = yield* tx.one(tables.synza_customer.where({ id: synzaCustomerId }).select("id"));
  if (Option.isNone(current))
    return yield* new CustomerMappingConflict({ reason: "MissingCustomer", synzaCustomerId });
  return yield* customerMapping(tx, tables, synzaCustomerId);
});

// @lat: [[stripe#Customer synchronization]]
export const customerMapping = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: CustomerMappingTable,
  synzaCustomerId: string,
) {
  const rows = yield* tx.all(
    tables.synza_stripe_customer
      .where({ synzaCustomerId })
      .select("id", "stripeCustomerId")
      .limit(2),
  );
  const row = yield* uniqueMapping(rows, synzaCustomerId);
  if (!row) return Option.none<CustomerAssociation>();
  return Option.some({ mappingId: row.id, providerCustomerId: row.stripeCustomerId });
});

export const uniqueMapping = Effect.fnUntraced(function* <
  Row extends Pick<SynzaStripeCustomer, "id" | "stripeCustomerId">,
>(rows: readonly Row[], synzaCustomerId: string) {
  if (rows.length > 1)
    return yield* new CustomerMappingConflict({ reason: "MultipleMappings", synzaCustomerId });
  const [row] = rows;
  if (!row) return;
  if (!row.stripeCustomerId.trim())
    return yield* new CustomerMappingConflict({
      reason: "BlankStripeCustomerId",
      synzaCustomerId,
      mappingId: row.id,
    });
  return row;
});

// @lat: [[customerLifecycle#Provider association]]
export const stripeCustomerOwner = Effect.fnUntraced(function* (
  tx: BillingReads,
  tables: SyncTables,
  stripeCustomerId: string,
) {
  const mappings = tables.synza_stripe_customer;
  const owners = yield* tx.all(
    mappings
      .where({ stripeCustomerId })
      .select("id", "preferenceObservedAt")
      .include({ customer: tables.synza_customer.select("id", "customerId") })
      .limit(2),
  );
  if (owners.length > 1)
    return yield* new CustomerMappingConflict({
      reason: "MultipleOwners",
      mappingIds: owners.map(({ id }) => id),
    });
  const [owner] = owners;
  if (!owner?.customer) return Option.none();
  return Option.some({
    customer: owner.customer,
    mappingId: owner.id,
    preferenceObservedAt: owner.preferenceObservedAt,
  });
});

class CustomerMappingConflict extends Data.TaggedError("CustomerMappingConflict")<{
  reason:
    | "AssociationChanged"
    | "DifferentStripeCustomer"
    | "StripeCustomerAlreadyOwned"
    | "MissingCustomer"
    | "MultipleMappings"
    | "BlankStripeCustomerId"
    | "MultipleOwners";
  synzaCustomerId?: string;
  mappingId?: string;
  mappingIds?: readonly string[];
}> {}
type CustomerMappingTable = Pick<typeof app, "synza_stripe_customer">;
type SyncContext = Pick<StripeContext, "db" | "stripe"> & { readonly tables: SyncTables };
type SyncTables = Pick<typeof app, "synza_customer" | "synza_stripe_customer">;
type CustomerTables = SyncTables &
  Pick<
    typeof app,
    | "synza_stripe_subscription"
    | "synza_stripe_purchase"
    | "synza_stripe_invoice"
    | "synza_stripe_payment_method"
  >;
