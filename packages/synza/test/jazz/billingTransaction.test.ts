import { assert, expectTypeOf, it } from "@effect/vitest";
import { Effect } from "effect";
import type { Scope } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import { JazzWriteRejected } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";

import { app, database } from "./memory.ts";

// @lat: [[storage#Jazz transaction acceptance]]
it.effect.each([
  ["serialization_conflict", 4],
  ["transaction_conflict", 4],
  ["permission_denied", 1],
] as const)("limits retries for %s", ([code, attempts]) =>
  Effect.gen(function* () {
    const db = yield* database;
    let count = 0;
    const rejected = new JazzWriteRejected({ code, transactionId: "tx", reason: "rejected" });
    const error = yield* Effect.flip(
      billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          count++;
          yield* tx.insert(app.synza_customer, { customerId: "org" });
          return yield* rejected;
        }),
      ),
    );
    assert.strictEqual(error, rejected);
    assert.strictEqual(count, attempts);
    assert.isEmpty(yield* db.all(app.synza_customer));
  }),
);

it("preserves the service requirements of the transaction body", () => {
  const run = (db: JazzDb) => billingTransaction(db, () => Effect.scope);
  expectTypeOf<Effect.Services<ReturnType<typeof run>>>().toEqualTypeOf<Scope.Scope>();
});
