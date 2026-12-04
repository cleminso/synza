import { Effect, Option } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import { JazzError } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";

import type { CustomerProvider } from "./integration.ts";
import { CustomerError, findCustomer, mapStorageError, validateCustomerId } from "./profile.ts";
import type { CustomerTables } from "./profile.ts";

export const deleteCustomer = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CustomerTables,
  input: { readonly id: string },
  provider: CustomerProvider,
) {
  const id = yield* Effect.try({
    try: () => validateCustomerId(input?.id),
    catch: () => new CustomerError({ code: "INVALID_INPUT", message: "Invalid Customer ID." }),
  });
  // @lat: [[customers#Removal]]
  // Core cannot establish the absence of provider-owned billing work.
  if (provider === null || provider === undefined) {
    return yield* new CustomerError({
      code: "SERVICE_UNAVAILABLE",
      message: "The payment integration is unavailable.",
    });
  }
  let attempted: { rowId: string; removalId: string } | undefined;
  const { rowId, removalId } = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const row = yield* findCustomer(tx, tables.synza_customers, id);
      if (!row)
        return yield* new CustomerError({ code: "NOT_FOUND", message: "Customer not found." });
      const removalId = row.removalId ?? crypto.randomUUID();
      if (row.removalId === null) {
        yield* tx.update(tables.synza_customers, row.id, { removalId });
      }
      attempted = { rowId: row.id, removalId };
      return attempted;
    }),
  ).pipe(
    Effect.catchIf(
      (error): error is JazzError =>
        error instanceof JazzError && error.operation === "serializableTransaction",
      (error) =>
        Effect.gen(function* () {
          const expected = attempted;
          if (!expected) return yield* error;
          const row = yield* db
            .one(tables.synza_customers.where({ id: expected.rowId }), { tier: "remote" })
            .pipe(Effect.mapError(() => error));
          if (Option.isNone(row) || row.value.removalId !== expected.removalId) return yield* error;
          return expected;
        }),
    ),
    Effect.mapError(mapStorageError),
  );
  const acceptProviderRemoval = yield* provider.prepareRemoval(db, rowId, removalId);
  // @lat: [[storage#Customer removal acceptance]]
  // Match the native identity and original intent, never a new holder of the public ID.
  yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const row = yield* tx.one(tables.synza_customers.where({ id: rowId }));
      if (Option.isNone(row)) return;
      if (row.value.removalId !== removalId) {
        return yield* new CustomerError({
          code: "CONFLICT",
          message: "Customer removal identity changed.",
        });
      }
      yield* acceptProviderRemoval(tx);
      for (const record of yield* tx.all(tables.synza_purchases.where({ customerId: rowId }))) {
        yield* tx.delete(tables.synza_purchases, record.id);
      }
      for (const record of yield* tx.all(
        tables.synza_report_receipts.where({ customerId: rowId }),
      )) {
        yield* tx.delete(tables.synza_report_receipts, record.id);
      }
      for (const record of yield* tx.all(tables.synza_entitlements.where({ customerId: rowId }))) {
        yield* tx.delete(tables.synza_entitlements, record.id);
      }
      for (const record of yield* tx.all(tables.synza_subscriptions.where({ customerId: rowId }))) {
        yield* tx.delete(tables.synza_subscriptions, record.id);
      }
      yield* tx.delete(tables.synza_customers, rowId);
    }),
  ).pipe(
    Effect.catchIf(
      (error): error is JazzError =>
        error instanceof JazzError && error.operation === "serializableTransaction",
      (error) =>
        Effect.gen(function* () {
          const row = yield* db
            .one(tables.synza_customers.where({ id: rowId }), { tier: "remote" })
            .pipe(Effect.mapError(() => error));
          if (Option.isSome(row)) return yield* error;
        }),
    ),
    Effect.mapError(mapStorageError),
  );
  return { success: true } as const;
});
