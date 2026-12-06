import { Effect, Predicate } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { stripeRequestOptions } from "#provider/requestPolicy.ts";

import {
  connectStripeCustomer,
  customerTransaction,
  readCustomerCreation,
  readCustomerAssociation,
  requireCustomer,
  unknownOutcome,
  type StripeCustomerOptions,
  type StripeCustomerTables,
} from "./association.ts";
import { reconcileCustomerCreation, sameCustomerDestination } from "./synchronize.ts";

const isMissing = (error: unknown) =>
  Predicate.isObjectOrArray(error) &&
  "statusCode" in error &&
  error.statusCode === 404 &&
  "code" in error &&
  error.code === "resource_missing";

// @lat: [[stripeExecution#Customer removal coordination]]
// Only native ownership is needed; removal does not reconstruct purchase terms.
const readRemoval = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerTables,
  customerId: string,
  removalId: string,
) {
  yield* requireCustomer(tx, tables, customerId, removalId);
  const association = yield* readCustomerAssociation(tx, tables, customerId);
  if (association && !association.stripeCustomerId) {
    const creation = yield* Effect.try({
      try: () => readCustomerCreation(association),
      catch: () => unknownOutcome("Stripe Customer creation evidence is invalid."),
    });
    if (creation) return yield* unknownOutcome("Stripe Customer creation is unconfirmed.");
  }
  if (association?.stripeCustomerId) {
    const owners = yield* tx.all(
      tables.synza_stripe_customer.where({ stripeCustomerId: association.stripeCustomerId }),
    );
    if (
      !association.accountId ||
      association.livemode === null ||
      owners.length !== 1 ||
      owners[0]?.id !== association.id
    )
      return yield* unknownOutcome("Stripe Customer ownership is unconfirmed.");
  }
  const purchases = yield* tx.all(tables.synza_purchases.where({ customerId }));
  const extensions = purchases.length
    ? yield* tx.all(
        tables.synza_stripe_subscription.where({
          purchaseId: { in: purchases.map((row) => row.id) },
        }),
      )
    : [];
  if (new Set(extensions.map((row) => row.purchaseId)).size !== extensions.length)
    return yield* unknownOutcome("Stripe purchase ownership is ambiguous.");
  if (
    !association?.stripeCustomerId &&
    (extensions.some((row) =>
      Object.entries(row).some(([key, value]) => {
        if (key === "id" || key === "purchaseId" || value === null) return false;
        return (
          value !== false ||
          !["scheduleCreated", "scheduleUpdated", "sourceCancellationConfirmed"].includes(key)
        );
      }),
    ) ||
      (yield* tx.all(tables.synza_stripe_invoice.where({ customerId }))).length ||
      (yield* tx.all(tables.synza_stripe_payment_method.where({ customerId }))).length)
  )
    return yield* unknownOutcome("Stripe records have no verified Customer association.");
  return { association, extensions };
});

// @lat: [[storage#Customer removal acceptance]]
// The callback carries scoped deletion proof into the final transaction; retries redo only DB work.
export const prepareStripeCustomerRemoval = Effect.fnUntraced(function* (
  options: StripeCustomerOptions & { readonly tables: StripeCustomerTables },
  customerId: string,
  removalId: string,
) {
  const { db, tables } = options;
  let association = yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      yield* requireCustomer(tx, tables, customerId, removalId);
      return yield* readCustomerAssociation(tx, tables, customerId);
    }),
  );
  const connection =
    association?.stripeCustomerId || association?.pendingRequestId
      ? yield* connectStripeCustomer(options)
      : undefined;
  if (association && !association.stripeCustomerId && association.pendingRequestId) {
    const unresolved = association;
    const creation = yield* Effect.try({
      try: () => readCustomerCreation(unresolved),
      catch: () => unknownOutcome("Stripe Customer creation evidence is invalid."),
    });
    if (!creation || !connection)
      return yield* unknownOutcome("Stripe Customer creation is unconfirmed.");
    yield* reconcileCustomerCreation(options, connection, customerId, creation);
  }
  ({ association } = yield* customerTransaction(db, (tx) =>
    readRemoval(tx, tables, customerId, removalId),
  ));
  const identity = association
    ? {
        id: association.id,
        stripeCustomerId: association.stripeCustomerId,
        accountId: association.accountId,
        livemode: association.livemode,
      }
    : undefined;
  if (identity?.stripeCustomerId) {
    if (!connection || !sameCustomerDestination(identity, connection))
      return yield* unknownOutcome("Stripe removal destination changed.");
    const target = identity.stripeCustomerId;
    const verified = yield* Effect.tryPromise({
      try: async () => {
        try {
          const deleted = await connection.stripe.customers.del(target, {}, stripeRequestOptions);
          if (deleted.id === target && deleted.deleted === true) return true;
        } catch {
          // A lost DELETE response is resolved against the same scoped Customer.
        }
        try {
          const customer = await connection.stripe.customers.retrieve(
            target,
            {},
            stripeRequestOptions,
          );
          return customer.id === target && customer.deleted === true;
        } catch (error) {
          if (isMissing(error)) return true;
          throw error;
        }
      },
      catch: () => unknownOutcome("Stripe Customer deletion is unconfirmed."),
    });
    if (!verified) return yield* unknownOutcome("Stripe Customer deletion is unconfirmed.");
  }
  return Effect.fnUntraced(function* (tx: JazzTransaction) {
    const current = yield* readRemoval(tx, tables, customerId, removalId);
    // Absence is an exact captured state, never a wildcard for a subsequently bound target.
    if (
      (identity === undefined && current.association !== undefined) ||
      (identity !== undefined &&
        (current.association?.id !== identity.id ||
          current.association.stripeCustomerId !== identity.stripeCustomerId ||
          current.association.accountId !== identity.accountId ||
          current.association.livemode !== identity.livemode))
    )
      return yield* unknownOutcome("Stripe Customer ownership changed during removal.");
    for (const row of yield* tx.all(tables.synza_stripe_invoice.where({ customerId })))
      yield* tx.delete(tables.synza_stripe_invoice, row.id);
    for (const row of yield* tx.all(tables.synza_stripe_payment_method.where({ customerId })))
      yield* tx.delete(tables.synza_stripe_payment_method, row.id);
    for (const row of current.extensions)
      yield* tx.delete(tables.synza_stripe_subscription, row.id);
    if (current.association) yield* tx.delete(tables.synza_stripe_customer, current.association.id);
  });
});
