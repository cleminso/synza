/* Confirm provider cleanup before deleting the bound Customer and local records. */
import { Data, DateTime, Effect, Option, Result } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import { decodeCustomerId } from "./input.ts";

// @lat: [[customerLifecycle#Delete acceptance]]
export const deleteCustomer = Effect.fnUntraced(function* <E>(
  db: JazzDb,
  tables: DeleteTables,
  input: unknown,
  provider: CustomerDeletion<E>,
) {
  const { id } = yield* decodeCustomerId(input);
  let bound: CustomerLink | undefined;
  const link = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* tx.one(tables.synza_customer.where({ customerId: id }));
      if (Option.isNone(customer)) return yield* new MissingCustomer();
      const customerId = customer.value.id;
      if (bound && customerId !== bound.customerId) return yield* new ChangedCustomer();
      const current = yield* provider.readLink(tx, customerId);
      if (
        bound &&
        (current.providerId !== bound.providerId || current.mappingId !== bound.mappingId)
      )
        return yield* new ChangedCustomer();
      bound = { customerId, ...current };
      return bound;
    }),
  );
  const { customerId, providerId } = link;
  if (providerId) yield* provider.deleteRemote(providerId);
  const result = yield* Effect.result(
    billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const customer = yield* tx.one(tables.synza_customer.where({ customerId: id }));
        if (Option.isNone(customer) || customer.value.id !== customerId)
          return yield* new ChangedCustomer();
        yield* removeLocal(tx, tables, link, provider);
      }),
    ),
  );
  if (Result.isFailure(result)) {
    const cause = result.failure;
    if (!(cause instanceof AcceptanceUnknown)) return yield* Effect.fail(cause);
    const confirmation = yield* Effect.result(
      billingTransaction(db, (tx) => tx.one(tables.synza_customer.where({ id: customerId }))),
    );
    if (Result.isFailure(confirmation) || Option.isSome(confirmation.success)) return yield* cause;
  }
  return { success: true } as const;
});

// @lat: [[customer#Delete a Customer]]
const removeLocal = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: DeleteTables,
  link: CustomerLink,
  provider: CustomerDeletion<E>,
) {
  const { customerId } = link;
  const grants = yield* tx.all(tables.synza_entitlement.where({ customerId }));
  const selections = yield* tx.all(tables.synza_subscription.where({ customerId }));
  const purchases = yield* tx.all(tables.synza_purchase.where({ customerId }));
  yield* provider.removeRecords(
    tx,
    link,
    purchases.map((row) => row.id),
  );
  for (const row of grants) yield* tx.delete(tables.synza_entitlement, row.id);
  for (const row of selections) yield* tx.delete(tables.synza_subscription, row.id);
  for (const row of purchases) yield* tx.delete(tables.synza_purchase, row.id);
  yield* tx.delete(tables.synza_customer, customerId);
  const recordedAt = yield* DateTime.nowAsDate;
  yield* tx.insert(tables.synza_activity_log, {
    customerId,
    kind: "customer.deleted",
    recordedAt,
    details: {},
  });
});

export class MissingCustomer extends Data.TaggedError("MissingCustomer") {}
class ChangedCustomer extends Data.TaggedError("ChangedCustomer") {}

type DeleteTables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_subscription"
  | "synza_purchase"
  | "synza_entitlement"
  | "synza_activity_log"
>;

export interface CustomerLink {
  readonly customerId: string;
  readonly mappingId: string | null;
  readonly providerId: string | null;
}
export interface CustomerDeletion<E> {
  readonly readLink: (
    tx: JazzTransaction,
    customerId: string,
  ) => Effect.Effect<Omit<CustomerLink, "customerId">, E>;
  readonly deleteRemote: (providerId: string) => Effect.Effect<void, E>;
  readonly removeRecords: (
    tx: JazzTransaction,
    link: CustomerLink,
    purchaseIds: readonly string[],
  ) => Effect.Effect<void, E>;
}
