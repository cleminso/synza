import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import Stripe from "stripe";

import { verifyUpgradeInvoice } from "#subscription/upgradeEvidence.provider.ts";

function fixture() {
  const invoice = {
    id: "in_upgrade",
    customer: "cus_test",
    currency: "usd",
    livemode: false,
    parent: {
      type: "subscription_details",
      subscription_details: { subscription: "sub_test", metadata: {} },
    },
    billing_reason: "subscription_update",
    status: "paid",
    status_transitions: { finalized_at: 150 },
    amount_remaining: 0,
    amount_paid_off_stripe: 0,
    amount_overpaid: 0,
    amount_shipping: 0,
    shipping_cost: null,
    from_invoice: null,
    latest_revision: null,
    automatic_tax: { enabled: false },
    amount_paid: 500,
    amount_due: 500,
    starting_balance: 0,
    ending_balance: 0,
    pre_payment_credit_notes_amount: 0,
    total_discount_amounts: [] as Array<{ discount: string; amount: number }>,
    total: 500,
    number: null,
    description: null,
    hosted_invoice_url: null,
    created: 150,
    period_start: 100,
    period_end: 200,
  };
  const target = {
    id: "il_target",
    invoice: invoice.id,
    livemode: false,
    currency: "usd",
    quantity: 1,
    parent: {
      type: "subscription_item_details",
      subscription_item_details: {
        subscription: "sub_test",
        subscription_item: "si_test",
        proration: true,
      },
    },
    period: { start: 150, end: 200 },
    pricing: {
      type: "price_details",
      price_details: { price: "price_target", product: "prod_target" },
    },
    amount: 1000,
  };
  const responses: Record<string, unknown> = {
    "/v1/invoices/in_upgrade": invoice,
    "/v1/invoices/in_upgrade/lines": [target],
  };
  const stripe = new Stripe("sk_test_local", {
    httpClient: {
      getClientName: () => "upgrade-evidence",
      makeRequest: async (_host, _port, path, method) => {
        assert.strictEqual(method, "GET");
        const pathname = new URL(path, "https://stripe.invalid").pathname;
        const value = responses[pathname];
        if (value === undefined) throw new Error(`Unexpected read: ${path}`);
        const body = structuredClone(
          Array.isArray(value)
            ? { object: "list", data: value, has_more: false, url: pathname }
            : value,
        );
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
    target,
    responses,
    options: {
      stripe,
      invoiceId: invoice.id,
      livemode: false,
      operationId: "upgrade",
      stripeCustomerId: "cus_test",
      subscriptionId: "sub_test",
      subscriptionItemId: "si_test",
      targetPriceId: "price_target",
      targetProductId: "prod_target",
      currency: "usd",
      prorationDate: 150,
      periodStartsAt: 100,
      periodEndsAt: 200,
      now: new Date(150000),
    },
  };
}

// @lat: [[stripe#Payment coverage evidence]]
for (const outcome of ["manual payment", "invoice credit", "discount", "minimum-charge debt"]) {
  it.effect(`accepts Stripe paid outcome from ${outcome} without funding reconstruction`, () =>
    Effect.gen(function* () {
      const f = fixture();
      if (outcome === "manual payment") f.invoice.amount_paid_off_stripe = 500;
      else {
        f.invoice.amount_paid = 0;
        f.invoice.amount_due = 0;
        if (outcome === "invoice credit") f.invoice.pre_payment_credit_notes_amount = 500;
        if (outcome === "minimum-charge debt") f.invoice.ending_balance = 500;
        if (outcome === "discount") {
          f.invoice.total = 0;
          f.invoice.total_discount_amounts = [{ discount: "di_external", amount: 500 }];
          f.target.amount = 0;
        }
      }
      const result = yield* verifyUpgradeInvoice(f.options);
      assert.strictEqual(result?.invoiceId, "in_upgrade");
      assert.strictEqual(result?.total, BigInt(f.invoice.total));
    }),
  );
}

it.effect("accepts additional invoice lines without reconstructing source credit provenance", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.responses["/v1/invoices/in_upgrade/lines"] = [
      { ...f.target, id: "il_credit", pricing: null, amount: -500 },
      f.target,
      { ...f.target, id: "il_extra", pricing: null, amount: 5 },
    ];
    assert.strictEqual((yield* verifyUpgradeInvoice(f.options))?.invoiceId, "in_upgrade");
  }),
);

it.effect("rejects ambiguous duplicate target service lines", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.responses["/v1/invoices/in_upgrade/lines"] = [f.target, { ...f.target, id: "il_duplicate" }];
    const result = yield* Effect.result(verifyUpgradeInvoice(f.options));
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
  }),
);

it.effect("retains a paid invoice credit total without requiring positive collection", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.invoice.total = -500;
    f.invoice.amount_paid = 0;
    f.invoice.amount_due = 0;
    assert.strictEqual((yield* verifyUpgradeInvoice(f.options))?.total, -500n);
  }),
);

for (const status of ["draft", "open"]) {
  it.effect(`keeps ${status} invoice unresolved`, () =>
    Effect.gen(function* () {
      const f = fixture();
      f.invoice.status = status;
      assert.isUndefined(yield* verifyUpgradeInvoice(f.options));
    }),
  );
}

const invalid = [
  [
    "wrong live/test mode",
    (f) => {
      f.invoice.livemode = true;
      f.target.livemode = true;
    },
  ],
  [
    "wrong Customer",
    (f) => {
      f.invoice.customer = "cus_other";
    },
  ],
  [
    "wrong invoice",
    (f) => {
      f.invoice.id = "in_other";
    },
  ],
  [
    "wrong subscription",
    (f) => {
      f.invoice.parent.subscription_details.subscription = "sub_other";
    },
  ],
  [
    "wrong currency",
    (f) => {
      f.invoice.currency = "eur";
    },
  ],
  [
    "renewal invoice",
    (f) => {
      f.invoice.billing_reason = "subscription_cycle";
    },
  ],
  [
    "wrong item",
    (f) => {
      f.target.parent.subscription_item_details.subscription_item = "si_other";
    },
  ],
  [
    "wrong Price",
    (f) => {
      f.target.pricing.price_details.price = "price_other";
    },
  ],
  [
    "wrong quantity",
    (f) => {
      f.target.quantity = 2;
    },
  ],
  [
    "wrong service start",
    (f) => {
      f.target.period.start = 151;
    },
  ],
  [
    "wrong service end",
    (f) => {
      f.target.period.end = 201;
    },
  ],
  [
    "missing native proration",
    (f) => {
      f.target.parent.subscription_item_details.proration = false;
    },
  ],
  [
    "unpaid invoice",
    (f) => {
      f.invoice.status = "uncollectible";
    },
  ],
] satisfies ReadonlyArray<readonly [string, (f: ReturnType<typeof fixture>) => void]>;

for (const [name, change] of invalid) {
  it.effect(`rejects ${name}`, () =>
    Effect.gen(function* () {
      const f = fixture();
      change(f);
      const result = yield* Effect.result(verifyUpgradeInvoice(f.options));
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
    }),
  );
}
