import { setImmediate } from "node:timers/promises";

import { assert, it } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber } from "effect";
import Stripe from "stripe";

import { readInvoiceObservation } from "#invoice/observation.provider.ts";

function fixture(
  onAllocationPage?: (page: number) => Promise<void>,
  onAllocationConsumed?: () => void,
) {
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
  const allocation = (id: string) => ({
    id,
    invoice: invoice.id,
    livemode: false,
    currency: "usd",
    status: "paid",
    amount_paid: 100 as number | null,
    payment: { type: "payment_record", payment_record: "pyr_shared" } as Record<string, unknown>,
  });
  const pages = [[allocation("inpay_first")], [allocation("inpay_second")]];
  const requests: string[] = [];
  const failedPages = new Set<number>();
  const stripe = new Stripe("sk_test_local", {
    maxNetworkRetries: 0,
    httpClient: {
      getClientName: () => "invoice-observation",
      makeRequest: async (_host, _port, path, method) => {
        requests.push(`${method} ${path}`);
        assert.strictEqual(method, "GET");
        const url = new URL(path, "https://stripe.invalid");
        let value: unknown;
        let statusCode = 200;
        if (url.pathname === "/v1/invoices/in_history") value = invoice;
        else if (url.pathname === "/v1/invoice_payments") {
          assert.strictEqual(url.searchParams.get("invoice"), invoice.id);
          assert.strictEqual(url.searchParams.get("status"), null);
          const cursor = url.searchParams.get("starting_after");
          const page = cursor === null ? 0 : 1;
          if (cursor !== null) assert.strictEqual(cursor, pages[0]!.at(-1)!.id);
          value = {
            object: "list",
            data: pages[page],
            has_more: page < pages.length - 1,
            url: "/v1/invoice_payments",
          };
          if (failedPages.has(page)) {
            statusCode = 400;
            value = { error: { type: "invalid_request_error", message: "Allocation read failed" } };
          }
          await onAllocationPage?.(page);
        } else throw new Error(`Forbidden provider request: ${method} ${path}`);
        const body = structuredClone(value);
        return {
          getStatusCode: () => statusCode,
          getHeaders: () => ({}),
          getRawResponse: () => body,
          toJSON: async () => {
            if (url.pathname === "/v1/invoice_payments") onAllocationConsumed?.();
            return body;
          },
          toStream: () => {
            throw new Error("Unexpected stream");
          },
        };
      },
    },
  });
  return {
    invoice,
    pages,
    requests,
    failedPages,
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
it.effect("observes all pages and keeps independent invoice amounts and payment records", () =>
  Effect.gen(function* () {
    const f = fixture();
    const result = yield* readInvoiceObservation(f.options);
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
      paymentSummaries: ["inpay_first", "inpay_second"].map((invoicePaymentId) => ({
        invoicePaymentId,
        paymentType: "payment_record",
        paymentId: "pyr_shared",
        status: "paid" as const,
        amountPaid: "100",
      })),
    });
    assert.strictEqual(f.requests.length, 3);
  }),
);

it.effect("normalizes an absent hosted invoice URL to null", () =>
  Effect.gen(function* () {
    const f = fixture();
    Object.assign(f.invoice, { hosted_invoice_url: undefined });
    const result = yield* readInvoiceObservation(f.options);
    assert.strictEqual(result.hostedUrl, null);
  }),
);

// @lat: [[stripeNotifications#Notifications and reconciliation#Agreed rule]]
for (const status of ["draft", "open", "paid", "uncollectible", "void", null]) {
  it.effect(`observes ${status} without settlement verification or assignment metadata`, () =>
    Effect.gen(function* () {
      const f = fixture();
      Object.assign(f.invoice, { status, total: -100, amount_paid: 0, amount_remaining: 0 });
      f.pages.splice(0, f.pages.length, []);
      const result = yield* readInvoiceObservation(f.options);
      assert.strictEqual(result.status, status);
      assert.strictEqual(result.total, -100n);
      assert.deepStrictEqual(result.paymentSummaries, []);
    }),
  );
}

it.effect("keeps nullable open and canceled allocations and expanded references", () =>
  Effect.gen(function* () {
    const f = fixture();
    Object.assign(f.invoice, { customer: { id: "cus_history" } });
    Object.assign(f.pages[0]![0]!, {
      invoice: { id: "in_history" },
      status: "open",
      amount_paid: null,
      payment: { type: "payment_intent", payment_intent: { id: "pi_history" } },
    });
    Object.assign(f.pages[1]![0]!, {
      status: "canceled",
      amount_paid: null,
      payment: { type: "charge", charge: "ch_history" },
    });
    const result = yield* readInvoiceObservation(f.options);
    assert.deepStrictEqual(result.paymentSummaries, [
      {
        invoicePaymentId: "inpay_first",
        paymentType: "payment_intent",
        paymentId: "pi_history",
        status: "open",
        amountPaid: null,
      },
      {
        invoicePaymentId: "inpay_second",
        paymentType: "charge",
        paymentId: "ch_history",
        status: "canceled",
        amountPaid: null,
      },
    ]);
  }),
);

it.effect("fails instead of returning a partial observation when a later page fails", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.failedPages.add(1);
    const result = yield* Effect.result(readInvoiceObservation(f.options));
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
  }),
);

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
it.effect("stops allocation pagination after invoice observation interruption", () =>
  Effect.gen(function* () {
    let markEntered!: () => void;
    let releaseResponse!: () => void;
    let markConsumed!: () => void;
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    const consumed = new Promise<void>((resolve) => {
      markConsumed = resolve;
    });
    const f = fixture(async (page) => {
      if (page !== 0) return;
      markEntered();
      await release;
    }, markConsumed);
    let completed = false;
    const processing = yield* readInvoiceObservation(f.options).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          completed = true;
        }),
      ),
      Effect.forkChild,
    );
    const exit = yield* Effect.gen(function* () {
      yield* Effect.promise(() => entered);
      yield* Fiber.interrupt(processing);
      return yield* Fiber.await(processing);
    }).pipe(Effect.ensuring(Effect.sync(() => releaseResponse())));
    yield* Effect.promise(() => consumed);
    yield* Effect.promise(() => setImmediate());
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isFalse(completed);
    assert.isFalse(f.requests.some((request) => request.includes("starting_after")));
  }),
);

it.effect("observes live-mode invoices only within the requested mode", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.invoice.livemode = true;
    for (const page of f.pages) for (const allocation of page) allocation.livemode = true;
    const result = yield* readInvoiceObservation({ ...f.options, livemode: true });
    assert.strictEqual(result.invoiceId, "in_history");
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

const invalidAllocations: readonly [string, Record<string, unknown>][] = [
  ["duplicate ID across pages", { id: "inpay_first" }],
  ["empty ID", { id: "" }],
  ["wrong invoice", { invoice: "in_other" }],
  ["wrong expanded invoice", { invoice: { id: "in_other" } }],
  ["wrong mode", { livemode: true }],
  ["wrong currency", { currency: "eur" }],
  ["unknown status", { status: "succeeded" }],
  ["unknown payment kind", { payment: { type: "bank_transfer", bank_transfer: "bt_test" } }],
  ["missing payment reference", { payment: { type: "charge" } }],
  ["empty payment reference", { payment: { type: "charge", charge: { id: "" } } }],
  ["negative amount", { amount_paid: -1 }],
  ["fractional amount", { amount_paid: 0.1 }],
  ["unsafe amount", { amount_paid: Number.MAX_SAFE_INTEGER + 1 }],
  ["missing amount", { amount_paid: undefined }],
  ["paid without amount", { amount_paid: null }],
  ["open with paid amount", { status: "open", amount_paid: 100 }],
];
for (const [name, patch] of invalidAllocations) {
  it.effect(`rejects allocation ${name}`, () =>
    Effect.gen(function* () {
      const f = fixture();
      Object.assign(f.pages[1]![0]!, patch);
      const result = yield* Effect.result(readInvoiceObservation(f.options));
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
    }),
  );
}
