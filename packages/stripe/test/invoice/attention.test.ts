import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import type Stripe from "stripe";

import { resolveInvoicePayment } from "#invoice/payment.ts";

import { stripeClient } from "../customer/client.ts";

// @lat: [[invoice#Payment attention]]
it.effect("draft invoices cannot prompt for payment before finalization", () =>
  Effect.gen(function* () {
    const client = stripeClient(() => assert.fail("Draft invoices need no payment lookup"));
    const draft = { status: "draft", payments: undefined, hosted_invoice_url: hostedUrl };
    assert.deepStrictEqual(yield* resolveInvoicePayment(client, invoice(draft), "cus_owner"), {
      status: "pending",
    });
    const failed = invoice({ ...draft, last_finalization_error: { type: "api_error" } });
    assert.deepStrictEqual(yield* resolveInvoicePayment(client, failed, "cus_owner"), {
      status: "pending",
      reason: "provider",
    });
    const location = invoice({
      ...draft,
      automatic_tax: { status: "requires_location_inputs" },
      last_finalization_error: { type: "invalid_request_error", message: "private" },
    });
    assert.deepStrictEqual(yield* resolveInvoicePayment(client, location, "cus_owner"), {
      status: "pending",
      reason: "customer_location",
    });
  }),
);

// @lat: [[invoice#Payment attention]]
it.effect("prefers expanded SDK authentication over hosted navigation without a request", () =>
  Effect.gen(function* () {
    const client = stripeClient(() => assert.fail("Unexpected Stripe request"));
    const payments = page([expanded(intent)]);
    const result = yield* resolveInvoicePayment(
      client,
      invoice({ payments, hosted_invoice_url: hostedUrl }),
      "cus_owner",
    );
    assert(result.status === "authentication");
    assert.equal(result.action.clientSecret, intent.client_secret);
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect("lists open payments and rejects competing defaults across pages", () =>
  Effect.gen(function* () {
    const client = stripeClient((method, path, query) => {
      assert.equal(method, "GET");
      assert.equal(path, "/v1/invoice_payments");
      assert.equal(query.get("invoice"), "in_start");
      assert.equal(query.get("status"), "open");
      assert.equal(query.get("expand[0]"), "data.payment.payment_intent");
      if (!query.has("starting_after")) return Response.json(page([expanded(intent)], true));
      assert.equal(query.get("starting_after"), payment.id);
      return Response.json(page([{ ...payment, id: "inpay_second" }]));
    });
    const error = yield* Effect.flip(
      resolveInvoicePayment(client, invoice({ payments: undefined }), "cus_owner"),
    );
    assert.equal(error._tag, "InvalidStripeResponse");
  }),
);

// @lat: [[billingApi#Shared representations]]
it.effect("continues only the open default payment across invoice payment pages", () =>
  Effect.gen(function* () {
    const client = stripeClient((method, path, query) => {
      assert.equal(method, "GET");
      if (path === "/v1/payment_intents/pi_current") return Response.json(intent);
      assert.equal(path, "/v1/invoice_payments");
      assert.equal(query.get("invoice"), "in_start");
      assert.equal(query.get("starting_after"), "inpay_old");
      return Response.json(page([payment]));
    });
    const payments = page([{ ...payment, id: "inpay_old", status: "canceled" }], true);
    const result = yield* resolveInvoicePayment(client, invoice({ payments }), "cus_owner");
    assert(result.status === "authentication");
    assert.deepEqual(result.action, {
      type: "use_stripe_sdk",
      paymentIntentId: intent.id,
      clientSecret: intent.client_secret,
    });
  }),
);

// @lat: [[subscription#Subscription results]]
it.effect("does not prompt during processing or offer an unusable continuation", () =>
  Effect.gen(function* () {
    const processing = yield* observe(
      { ...intent, status: "processing" },
      { hosted_invoice_url: hostedUrl },
    );
    assert.deepEqual(processing, { status: "pending" });
    for (const url of ["http://pay.test", "https://user:password@pay.test", null]) {
      const missing = yield* observe(
        { ...intent, client_secret: null },
        { hosted_invoice_url: url },
      );
      assert.deepEqual(missing, { status: "payment_required" });
    }
  }),
);

// @lat: [[subscription#Subscription results]]
it.effect("keeps hosted navigation independent of summary amounts and payment attempts", () =>
  Effect.gen(function* () {
    const changes = { hosted_invoice_url: hostedUrl, attempted: true };
    const hosted = { status: "invoice", url: hostedUrl } as const;
    const confirmation = { ...intent, status: "requires_confirmation" };
    assert.deepStrictEqual(yield* observe(confirmation), { status: "payment_required" });
    assert.deepStrictEqual(yield* observe(confirmation, changes), {
      ...hosted,
      invoice: {
        invoiceId: "in_start",
        currency: "usd",
        status: "open",
        totalAmount: 400,
        hostedUrl,
      },
    });
    for (const total of [undefined, Number.MAX_SAFE_INTEGER + 1]) {
      assert.deepStrictEqual(
        yield* observe({ ...intent, client_secret: null }, { ...changes, total }),
        hosted,
      );
    }
    assert.deepStrictEqual(
      yield* observe({ ...intent, status: "requires_payment_method" }, { attempted: true }),
      { status: "payment_required" },
    );
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect("rejects ambiguous, malformed or foreign evidence even with a hosted URL", () =>
  Effect.gen(function* () {
    for (const changes of [
      { customer: "cus_other" },
      { object: "other" },
      { payments: page([{ ...payment, currency: "eur" }]) },
      { payments: page([{ ...payment, invoice: "in_other" }]) },
      { payments: page([expanded({ ...intent, customer: "cus_other" })]) },
      { payments: page([expanded({ ...intent, currency: "eur" })]) },
      { payments: page([payment, { ...payment, id: "inpay_second" }]) },
      { payments: page([], true) },
      { payments: { object: "list", data: [] } },
      { status: "draft", last_finalization_error: { type: "" } },
    ]) {
      const error = yield* Effect.flip(
        observe(intent, { hosted_invoice_url: hostedUrl, ...changes }),
      );
      assert.equal(error._tag, "InvalidStripeResponse");
    }
    for (const changes of [
      { customer: "cus_other" },
      { id: "pi_other" },
      { currency: "eur" },
      { status: "unknown" },
      { client_secret: `${intent.client_secret} invalid` },
    ]) {
      const error = yield* Effect.flip(
        observe({ ...intent, ...changes }, { hosted_invoice_url: hostedUrl }),
      );
      assert.equal(error._tag, "InvalidStripeResponse");
      assert.notInclude(JSON.stringify(error), intent.client_secret);
    }
  }),
);

const hostedUrl = "https://pay.test/current";
const intent = {
  object: "payment_intent",
  id: "pi_current",
  customer: "cus_owner",
  currency: "usd",
  latest_charge: "ch_first",
  status: "requires_action",
  next_action: { type: "use_stripe_sdk" },
  client_secret: "pi_current_secret_private",
};
const payment = {
  object: "invoice_payment",
  id: "inpay_current",
  invoice: "in_start",
  currency: "usd",
  is_default: true,
  status: "open",
  payment: { type: "payment_intent", payment_intent: intent.id },
};

function expanded(value: typeof intent) {
  return { ...payment, payment: { ...payment.payment, payment_intent: value } };
}

function page(data: readonly unknown[], hasMore = false) {
  return { object: "list", data, has_more: hasMore };
}

function invoice(changes: object) {
  return {
    object: "invoice",
    id: "in_start",
    customer: "cus_owner",
    status: "open",
    currency: "usd",
    total: 400,
    attempt_count: 1,
    payments: page([payment]),
    ...changes,
  } as Stripe.Invoice;
}

function observe(response: object, changes = {}) {
  const client = stripeClient((method, path) => {
    assert.equal(method, "GET");
    assert.equal(path, "/v1/payment_intents/pi_current");
    return Response.json(response);
  });
  return resolveInvoicePayment(client, invoice(changes), "cus_owner");
}
