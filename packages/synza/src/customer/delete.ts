import { Data, DateTime, Effect, Option, Result } from "effect";
import { type JazzDb, JazzError, type JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import { decodeCustomerId } from "./input.ts";

class MissingCustomer extends Data.TaggedError("NOT_FOUND") {}
class ChangedCustomer extends Data.TaggedError("CONFLICT") {}
class UncertainDelete extends Data.TaggedError("OUTCOME_UNKNOWN")<{ cause: JazzError }> {}

type DeleteTables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_subscription"
  | "synza_purchase"
  | "synza_entitlement"
  | "synza_activity_log"
>;

interface Removal<E, F> {
  readonly association: string | null;
  readonly cleanup: Effect.Effect<void, E>;
  readonly removeRecords: (
    tx: JazzTransaction,
    purchaseIds: readonly string[],
  ) => Effect.Effect<void, F>;
}

// @lat: [[customer#Delete a Customer]]
const removeLocal = Effect.fnUntraced(function* <E, F>(
  tx: JazzTransaction,
  tables: DeleteTables,
  customerId: string,
  removal: Removal<E, F>,
) {
  const grants = yield* tx.all(tables.synza_entitlement.where({ customerId }));
  const selections = yield* tx.all(tables.synza_subscription.where({ customerId }));
  const purchases = yield* tx.all(tables.synza_purchase.where({ customerId }));
  yield* removal.removeRecords(
    tx,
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

// @lat: [[customerLifecycle#Delete acceptance]]
export const deleteCustomer = Effect.fnUntraced(function* <E, F, G>(
  db: JazzDb,
  tables: DeleteTables,
  input: unknown,
  prepareDelete: (tx: JazzTransaction, customerId: string) => Effect.Effect<Removal<E, F>, G>,
) {
  const { id } = yield* decodeCustomerId(input);
  let bound = Option.none<{ customerId: string; association: string | null }>();
  const { customerId, removal } = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* tx.one(tables.synza_customer.where({ customerId: id }));
      if (Option.isNone(customer)) return yield* new MissingCustomer();
      const customerId = customer.value.id;
      if (Option.isSome(bound) && customerId !== bound.value.customerId)
        return yield* new ChangedCustomer();
      const removal = yield* prepareDelete(tx, customerId);
      if (Option.isSome(bound) && removal.association !== bound.value.association)
        return yield* new ChangedCustomer();
      bound = Option.some({ customerId, association: removal.association });
      return { customerId, removal };
    }),
  );
  yield* removal.cleanup;
  const result = yield* Effect.result(
    billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const customer = yield* tx.one(tables.synza_customer.where({ customerId: id }));
        if (Option.isNone(customer) || customer.value.id !== customerId)
          return yield* new ChangedCustomer();
        yield* removeLocal(tx, tables, customerId, removal);
      }),
    ),
  );
  if (Result.isFailure(result)) {
    const cause = result.failure;
    if (!(cause instanceof JazzError) || cause.operation !== "serializableTransaction")
      return yield* Effect.fail(cause);
    const confirmation = yield* Effect.result(
      billingTransaction(db, (tx) => tx.one(tables.synza_customer.where({ id: customerId }))),
    );
    if (Result.isFailure(confirmation) || Option.isSome(confirmation.success))
      return yield* new UncertainDelete({ cause });
  }
  return { success: true } as const;
});
