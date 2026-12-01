import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import Stripe from "stripe";

import { readInvoiceObservation } from "#invoice/observation.provider.ts";

function fixture() {
  const invoice = {
    id: "in_history",
    customer: "cus_history",
    livemode: false,
    currency: "usd",
    number: null,
    description: "Invoice memo",
    hosted_invoice_url: null,
    created: 100,
    period_start: 100,
    period_end: 200,
    status: "open",
    total: 1000,
    amount_paid: 100,
    amount_remaining: 700,
  };
  const requests: string[] = [];
  const stripe = new Stripe("sk_test_local", {
    maxNetworkRetries: 0,
    httpClient: {
      getClientName: () => "invoice-observation",
      makeRequest: async (_host, _port, path, method) => {
        requests.push(`${method} ${path}`);
        assert.strictEqual(method, "GET");
        assert.strictEqual(path, "/v1/invoices/in_history");
        const body = structuredClone(invoice);
        return {
          getStatusCode: () => 200,
          getHeaders: () => ({}),
          getRawResponse: () => body,
          toJSON: async () => body,
          toStream: () => {
            throw new Error("Unexpected stream");
          },
        };
      },
    },
  });
  return {
    invoice,
    requests,
    options: {
      stripe,
      invoiceId: invoice.id,
      stripeCustomerId: "cus_history",
      livemode: false,
      now: new Date(300000),
    },
  };
}

// @lat: [[stripeSchema#Stripe tables#Invoice summary]]
it.effect("observes independent invoice amounts without reading payment allocations", () =>
  Effect.gen(function* () {
    const f = fixture();
    const result = yield* readInvoiceObservation(f.options);
    assert.isFalse("paymentSummaries" in result);
    assert.deepStrictEqual(f.requests, ["GET /v1/invoices/in_history"]);
    assert.deepStrictEqual(result, {
      invoiceId: "in_history",
      number: null,
      description: "Invoice memo",
      hostedUrl: null,
      createdAt: new Date(100000),
      periodStartAt: new Date(100000),
      periodEndAt: new Date(200000),
      status: "open",
      currency: "usd",
      total: 1000n,
      amountPaid: 100n,
      amountRemaining: 700n,
      syncedAt: new Date(300000),
    });
  }),
);

it.effect("normalizes an absent hosted invoice URL to null", () =>
  Effect.gen(function* () {
    const f = fixture();
    Object.assign(f.invoice, { hosted_invoice_url: undefined });
    assert.strictEqual((yield* readInvoiceObservation(f.options)).hostedUrl, null);
  }),
);

// @lat: [[stripeNotifications#Notifications and reconciliation]]
for (const status of ["draft", "open", "paid", "uncollectible", "void", null]) {
  it.effect(`observes ${status} without settlement verification or assignment metadata`, () =>
    Effect.gen(function* () {
      const f = fixture();
      Object.assign(f.invoice, { status, total: -100, amount_paid: 0, amount_remaining: 0 });
      const result = yield* readInvoiceObservation(f.options);
      assert.strictEqual(result.status, status);
      assert.strictEqual(result.total, -100n);
    }),
  );
}

it.effect("accepts expanded Customer references", () =>
  Effect.gen(function* () {
    const f = fixture();
    Object.assign(f.invoice, { customer: { id: "cus_history" } });
    assert.strictEqual((yield* readInvoiceObservation(f.options)).invoiceId, "in_history");
  }),
);

it.effect("observes live-mode invoices only within the requested mode", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.invoice.livemode = true;
    assert.strictEqual(
      (yield* readInvoiceObservation({ ...f.options, livemode: true })).invoiceId,
      "in_history",
    );
  }),
);

const invalidInvoices: readonly [string, Record<string, unknown>][] = [
  ["wrong ID", { id: "in_other" }],
  ["wrong Customer", { customer: "cus_other" }],
  ["missing Customer", { customer: null }],
  ["wrong mode", { livemode: true }],
  ["invalid currency", { currency: "" }],
  ["noncanonical currency", { currency: "USD" }],
  ["unsafe total", { total: Number.MAX_SAFE_INTEGER + 1 }],
  ["fractional total", { total: 0.5 }],
  ["missing paid amount", { amount_paid: null }],
  ["negative paid amount", { amount_paid: -1 }],
  ["unsafe remaining amount", { amount_remaining: Number.MAX_SAFE_INTEGER + 1 }],
  ["invalid period", { period_start: -1 }],
  ["invalid timestamp", { created: 9000000000000 }],
  ["unknown status", { status: "settled" }],
  ["missing description", { description: undefined }],
];
for (const [name, patch] of invalidInvoices) {
  it.effect(`rejects invoice ${name}`, () =>
    Effect.gen(function* () {
      const f = fixture();
      Object.assign(f.invoice, patch);
      const result = yield* Effect.result(readInvoiceObservation(f.options));
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
    }),
  );
}
