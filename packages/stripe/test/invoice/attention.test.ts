import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import type Stripe from "stripe";

import { resolveInvoicePayment } from "#invoice/payment.ts";

import { stripeClient } from "../customer/client.ts";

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
    assert(result._tag === "Authentication");
    assert.deepEqual(result.requiredAction, {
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
      {
        hosted_invoice_url: hostedUrl,
      },
    );
    assert.deepEqual(processing, { _tag: "Pending" });
    for (const url of ["http://pay.test", "https://user:password@pay.test", null]) {
      const missing = yield* observe(
        { ...intent, client_secret: null },
        { hosted_invoice_url: url },
      );
      assert.deepEqual(missing, {
        _tag: "NoContinuation",
        condition: "authentication_required",
      });
    }
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect("rejects ambiguous, malformed or foreign evidence even with a hosted URL", () =>
  Effect.gen(function* () {
    for (const changes of [
      { payments: page([{ ...payment, invoice: "in_other" }]) },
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
  const client = stripeClient(() => Response.json(response));
  return resolveInvoicePayment(client, invoice(changes), "cus_owner");
}
