import { Data, Effect, Option } from "effect";
import { type JazzDb, JazzError, type JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingTransaction } from "synza/jazz";

import type { app, SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";

import { remove, synchronize } from "./requests.ts";

class AssociationConflict extends Data.TaggedError("CONFLICT") {}
class UncertainAssociation extends Data.TaggedError("OUTCOME_UNKNOWN")<{ cause: JazzError }> {}
type Tables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_stripe_customer"
  | "synza_stripe_subscription"
  | "synza_stripe_purchase"
  | "synza_stripe_invoice"
  | "synza_stripe_payment_method"
>;

// @lat: [[stripe#Customer synchronization]]
const association = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  customerId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_customer.where({ customerId }));
  if (rows.length > 1) return yield* new AssociationConflict();
  const [row] = rows;
  if (!row) return { mappingId: null, stripeCustomerId: null };
  const { stripeCustomerId } = row;
  if (stripeCustomerId !== null) {
    const owners = yield* tx.all(tables.synza_stripe_customer.where({ stripeCustomerId }));
    if (!stripeCustomerId.trim() || owners.length !== 1 || owners[0].id !== row.id)
      return yield* new AssociationConflict();
  }
  return { mappingId: row.id, stripeCustomerId };
});

export function customerProvider(db: JazzDb, tables: Tables, client: Stripe) {
  // @lat: [[stripe#Customer synchronization]]
  const sync = Effect.fnUntraced(function* (customer: SynzaCustomer) {
    const customerId = customer.id;
    const readLink = Effect.fnUntraced(function* (tx: JazzTransaction) {
      const current = yield* tx.one(tables.synza_customer.where({ id: customerId }));
      if (Option.isNone(current)) return yield* new AssociationConflict();
      return yield* association(tx, tables, customerId);
    });
    const link = yield* billingTransaction(db, readLink);
    const stripeCustomerId = yield* synchronize(client, customer, link.stripeCustomerId);
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const current = yield* readLink(tx);
        if (current.stripeCustomerId === stripeCustomerId) return;
        if (link.stripeCustomerId || current.stripeCustomerId)
          return yield* new AssociationConflict();
        const owner = yield* tx.one(tables.synza_stripe_customer.where({ stripeCustomerId }));
        if (Option.isSome(owner)) return yield* new AssociationConflict();
        if (current.mappingId) {
          yield* tx.update(tables.synza_stripe_customer, current.mappingId, { stripeCustomerId });
        } else {
          yield* tx.insert(tables.synza_stripe_customer, { customerId, stripeCustomerId });
        }
      }),
    ).pipe(
      Effect.mapError((cause) =>
        cause instanceof JazzError && cause.operation === "serializableTransaction"
          ? new UncertainAssociation({ cause })
          : cause,
      ),
    );
  });

  // @lat: [[customerLifecycle#Delete acceptance]]
  const prepareDelete = Effect.fnUntraced(function* (tx: JazzTransaction, customerId: string) {
    const { mappingId, stripeCustomerId } = yield* association(tx, tables, customerId);
    const removeRecords = Effect.fnUntraced(function* (
      tx: JazzTransaction,
      purchaseIds: readonly string[],
    ) {
      const current = yield* association(tx, tables, customerId);
      if (current.mappingId !== mappingId || current.stripeCustomerId !== stripeCustomerId)
        return yield* new AssociationConflict();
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
    return {
      association: stripeCustomerId,
      cleanup: stripeCustomerId ? remove(client, stripeCustomerId) : Effect.void,
      removeRecords,
    };
  });

  // @lat: [[customer#Customer summaries]]
  const observations = Effect.fnUntraced(function* (
    tx: JazzTransaction,
    customerId: string,
    currentAssignmentId: string,
  ) {
    const rows = yield* tx.all(tables.synza_stripe_subscription.where({ currentAssignmentId }));
    if (!rows.length)
      return { billingStatus: null, currentPeriodStart: null, currentPeriodEnd: null };
    const [row] = rows;
    const link = yield* association(tx, tables, customerId);
    if (
      rows.length !== 1 ||
      !link.stripeCustomerId ||
      link.mappingId !== row.stripeCustomerMappingId ||
      !row.stripeSubscriptionId
    ) {
      return yield* new AssociationConflict();
    }
    const owners = yield* tx.all(
      tables.synza_stripe_subscription.where({ stripeSubscriptionId: row.stripeSubscriptionId }),
    );
    if (owners.length !== 1) return yield* new AssociationConflict();
    return {
      billingStatus: row.status,
      currentPeriodStart: row.stripeSubscriptionItemId ? row.currentPeriodStartAt : null,
      currentPeriodEnd: row.stripeSubscriptionItemId ? row.currentPeriodEndAt : null,
    };
  });

  return { sync, prepareDelete, observations };
}
