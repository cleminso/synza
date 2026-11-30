import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import type { BillingReads, InvoiceSummary } from "#billing/billingRead.model.ts";
import { listInvoices, listPaymentMethods } from "#billing/financial.query.ts";
import type { SynzaError } from "#error/synzaError.ts";

import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

const openStore = Effect.fnUntraced(function* () {
  const backend = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (value) => Effect.promise(() => value.close()),
  );
  yield* Effect.promise(() => backend.ready());
  const db = Jazz.fromDb(backend.db);
  const now = new Date(0);
  const customer = yield* db.serializableTransaction((tx) =>
    tx.insert(app.synza_customers, {
      customerId: "public-customer",
      recordedAt: now,
      updatedAt: now,
    }),
  );
  return { db, customer };
});

const invoice = (id: string): InvoiceSummary => ({
  invoiceId: id,
  number: null,
  description: null,
  hostedUrl: null,
  createdAt: new Date(0),
  periodStartAt: new Date(0),
  periodEndAt: new Date(0),
  status: null,
  currency: "usd",
  total: 9007199254740993n,
  amountPaid: 0n,
  amountRemaining: 9007199254740993n,
  paymentSummaries: null,
});

describe("local financial query boundary", () => {
  // @lat: [[billingReads#Financial reads]]
  it.live("resolves the public Customer and pages the accepted local results without writes", () =>
    Effect.gen(function* () {
      const { db, customer } = yield* openStore();
      const before = yield* db.all(app.synza_customers);
      // Local-read capability double: adapter projection and provider behavior are not tested here.
      const reads: Pick<BillingReads, "invoices" | "paymentMethods"> = {
        invoices: (_tx, customerRowId) => {
          assert.strictEqual(customerRowId, customer.id);
          return Effect.succeed([invoice("in_a"), invoice("in_b"), invoice("in_c")]);
        },
        paymentMethods: () => Effect.succeed([]),
      };
      assert.deepStrictEqual(
        yield* listInvoices(db, app, reads, {
          customerId: "public-customer",
          limit: 1,
          offset: 1,
        }),
        { data: [invoice("in_b")], total: 3, hasMore: true, limit: 1, offset: 1 },
      );
      assert.deepStrictEqual(
        yield* listInvoices(db, app, reads, {
          customerId: "public-customer",
          offset: 8,
        }),
        { data: [], total: 3, hasMore: false, limit: 50, offset: 8 },
      );
      assert.deepStrictEqual(
        yield* listPaymentMethods(db, app, reads, { customerId: "public-customer" }),
        { data: [], total: 0, hasMore: false, limit: 50, offset: 0 },
      );
      assert.deepStrictEqual(yield* db.all(app.synza_customers), before);
    }),
  );

  it.live(
    "rejects invalid pagination and missing Customers before reading provider observations",
    () =>
      Effect.gen(function* () {
        const { db } = yield* openStore();
        const forbidden = () =>
          Effect.die(new Error("Invalid queries must not reach observations."));
        const reads = { invoices: forbidden, paymentMethods: forbidden };
        for (const pagination of [
          { limit: 0 },
          { limit: 1.5 },
          { limit: Number.MAX_SAFE_INTEGER + 1 },
          { offset: -1 },
          { offset: Number.POSITIVE_INFINITY },
          { offset: Number.MAX_SAFE_INTEGER + 1 },
        ]) {
          for (const query of [listInvoices, listPaymentMethods]) {
            const result = yield* Effect.result<unknown, SynzaError, never>(
              query(db, app, reads, { customerId: "public-customer", ...pagination }),
            );
            assert.strictEqual(result._tag, "Failure");
            if (result._tag === "Failure") assert.strictEqual(result.failure.code, "INVALID_INPUT");
          }
        }
        for (const query of [listInvoices, listPaymentMethods]) {
          const absent = yield* Effect.result<unknown, SynzaError, never>(
            query(db, app, reads, { customerId: "missing" }),
          );
          assert.strictEqual(absent._tag, "Failure");
          if (absent._tag === "Failure") assert.strictEqual(absent.failure.code, "NOT_FOUND");
          const invalid = yield* Effect.result<unknown, SynzaError, never>(
            query(db, app, reads, { customerId: "" }),
          );
          assert.strictEqual(invalid._tag, "Failure");
          if (invalid._tag === "Failure") assert.strictEqual(invalid.failure.code, "INVALID_INPUT");
        }
      }),
  );
});
