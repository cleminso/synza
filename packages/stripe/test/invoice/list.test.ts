import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import { createSynza } from "synza";
import type { InvoiceList } from "synza";
import { createSynza as createScopedSynza } from "synza/effect";
import type { InvoiceSummary } from "synza/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { stripeProvider } from "#setup/provider.ts";

import { stripeClient } from "../customer/client.ts";

// @lat: [[invoice#List invoices]]
it.effect("both APIs page only the Customer's finalized Invoices, including legacy history", () =>
  Effect.gen(function* () {
    const jazz = yield* Effect.acquireRelease(
      Effect.sync(() => createJazz({ app, permissions, store: memory() })),
      (store) => Effect.promise(() => store.close()),
    );
    const options = {
      plans: [],
      storage: { type: "host", load: () => ({ jazz, app }) },
      provider: stripeProvider({
        client: stripeClient(() => assert.fail("Unexpected Stripe request")),
        account: "acct_test",
        livemode: false,
        webhookSecret: "whsec_test",
      }),
    } as const;
    const billing = yield* createScopedSynza(options);
    const promise = yield* Effect.acquireRelease(
      Effect.sync(() => createSynza(options)),
      (api) => Effect.promise(() => api.close()),
    );
    const customerId = "org";
    const missing = yield* Effect.flip(billing.listInvoices({ customerId }));
    assert.strictEqual(missing.code, "NOT_FOUND");
    const observer = yield* Effect.promise(() => jazz.createClient());
    const db = Jazz.fromDb(observer.db);
    assert.isEmpty(yield* db.all(app.synza_customer));
    const fields = {
      currency: "usd",
      periodStartAt: new Date(0),
      periodEndAt: new Date(1000),
    };
    const total = -9007199254740993n;
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const owner = yield* tx.insert(app.synza_customer, { customerId });
        const other = yield* tx.insert(app.synza_customer, { customerId: "other" });
        for (const [id, status, created] of [
          ["draft", "draft", 5],
          ["unknown", null, 4],
          ["foreign", "paid", 4],
          ["b", "paid", 2],
          ["a", "open", 2],
          ["newest", null, 3],
          ["old", "void", 1],
        ] as const) {
          yield* tx.insert(app.synza_stripe_invoice, {
            ...fields,
            synzaCustomerId: id === "foreign" ? other.id : owner.id,
            stripeInvoiceId: id,
            status,
            totalAmountMinorUnits: total,
            paidAmountMinorUnits: 20n,
            remainingAmountMinorUnits: 5n,
            createdAt: new Date(created * 1000),
            observedAt: id === "newest" ? new Date(9000) : null,
          });
        }
      }),
    );
    const input = { customerId, limit: 2, offset: 1 };
    const page = yield* billing.listInvoices(input);
    const first: InvoiceSummary = {
      ...fields,
      invoiceId: "a",
      amountPaid: 20n,
      amountRemaining: 5n,
      total,
      status: "open",
      createdAt: new Date(2000),
      number: null,
      description: null,
      hostedUrl: null,
    };
    const expected: InvoiceList = {
      data: [first, { ...first, invoiceId: "b", status: "paid" }],
      total: 4,
      limit: 2,
      offset: 1,
      hasMore: true,
    };
    assert.deepStrictEqual(page, expected);
    const result = yield* Effect.promise(() => promise.listInvoices(input));
    assert.deepStrictEqual(result, expected);
    const all = yield* billing.listInvoices({ customerId });
    assert.deepStrictEqual(
      all.data.map((row) => row.invoiceId),
      ["newest", "a", "b", "old"],
    );
    assert.deepInclude(all, { total: 4, limit: 50, offset: 0, hasMore: false });
    // @lat: [[billingApi#Financial query pagination]]
    const limit = Number.MAX_SAFE_INTEGER;
    assert.deepStrictEqual(yield* billing.listInvoices({ customerId, limit, offset: 1 }), {
      data: all.data.slice(1),
      total: 4,
      limit,
      offset: 1,
      hasMore: false,
    });
    assert.deepStrictEqual(yield* billing.listInvoices({ customerId, offset: 5 }), {
      data: [],
      total: 4,
      limit: 50,
      offset: 5,
      hasMore: false,
    });
    assert.strictEqual(
      (yield* Effect.flip(billing.listInvoices({ customerId, limit: 0 }))).code,
      "INVALID_INPUT",
    );
  }),
);
