import { setImmediate } from "node:timers/promises";

import { assert, it } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber } from "effect";
import Stripe from "stripe";

import { verifyUpgradeInvoice } from "#subscription/upgradeEvidence.provider.ts";

function fixture(hooks?: {
  readonly beforeResponse?: (pathname: string) => Promise<void>;
  readonly afterBodyRead?: (pathname: string) => void;
}) {
  const metadata = {
    synza_operation_id: "upgrade",
    synza_plan_version_id: "version",
    synza_request_id: "request",
  };
  const invoice = {
    id: "in_upgrade",
    customer: "cus_test",
    currency: "usd",
    livemode: false,
    parent: {
      type: "subscription_details",
      subscription_details: { subscription: "sub_test", metadata },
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
    total: 500,
    amount_paid: 500,
    amount_due: 500,
    discounts: [],
    starting_balance: 0,
    ending_balance: 0,
    pre_payment_credit_notes_amount: 0,
    post_payment_credit_notes_amount: 0,
    number: null,
    description: null,
    hosted_invoice_url: null,
    created: 150,
    period_start: 100,
    period_end: 200,
  };
  const line = (id: string, price: string, product: string, amount: number) => ({
    id,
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
        proration_details: {
          credited_items:
            amount < 0 ? { invoice: "in_source", invoice_line_items: ["il_source"] } : null,
        },
      },
    },
    period: { start: 150, end: 200 },
    pricing: {
      type: "price_details",
      price_details: { price, product },
      unit_amount_decimal: null,
    },
    amount,
    discounts: [],
    discount_amounts: [],
    taxes: [],
  });
  const debit = line("il_debit", "price_target", "prod_target", 1000);
  const credit = line("il_credit", "price_source", "prod_source", -500);
  const original = {
    ...line("il_source", "price_source", "prod_source", 1000),
    invoice: "in_source",
    parent: {
      type: "subscription_item_details",
      subscription_item_details: {
        subscription: "sub_test",
        subscription_item: "si_test",
        proration: false,
        proration_details: { credited_items: null },
      },
    },
    period: { start: 100, end: 200 },
  };
  const sourceInvoice = {
    ...invoice,
    id: "in_source",
    billing_reason: "subscription_cycle",
    parent: {
      type: "subscription_details",
      subscription_details: {
        subscription: "sub_test",
        metadata: { synza_operation_id: "source" },
      },
    },
  };
  const payment = {
    id: "inpay_test",
    invoice: invoice.id,
    currency: "usd",
    livemode: false,
    status: "paid",
    amount_paid: 500,
    amount_requested: 500,
    payment: { type: "charge", charge: "ch_test" },
  };
  const charge = {
    id: "ch_test",
    payment_intent: null,
    customer: "cus_test",
    currency: "usd",
    livemode: false,
    status: "succeeded",
    paid: true,
    captured: true,
    refunded: false,
    disputed: false,
    amount_captured: 500,
    amount_refunded: 0,
    payment_method_details: { type: "card" },
  };
  const responses: Record<string, unknown> = {
    "/v1/invoices/in_upgrade": invoice,
    "/v1/invoices/in_upgrade/lines": [debit, credit],
    "/v1/invoices/in_source": sourceInvoice,
    "/v1/invoices/in_source/lines": [original],
    "/v1/invoice_payments": [payment],
    "/v1/charges/ch_test": charge,
    "/v1/customers/cus_test/balance_transactions": [],
    "/v1/credit_notes": [],
  };
  const requests: string[] = [];
  const stripe = new Stripe("sk_test_local", {
    httpClient: {
      getClientName: () => "upgrade-evidence",
      makeRequest: async (_host, _port, path, method) => {
        assert.strictEqual(method, "GET");
        const pathname = new URL(path, "https://stripe.invalid").pathname;
        requests.push(pathname);
        await hooks?.beforeResponse?.(pathname);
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
          toJSON: async () => {
            hooks?.afterBodyRead?.(pathname);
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
    debit,
    credit,
    original,
    sourceInvoice,
    payment,
    charge,
    responses,
    requests,
    options: {
      stripe,
      invoiceId: invoice.id,
      operationId: "upgrade",
      stripeCustomerId: "cus_test",
      subscriptionId: "sub_test",
      subscriptionItemId: "si_test",
      sourceOperationId: "source",
      sourceAssignmentId: "assignment",
      sourceInvoiceId: "in_source",
      sourcePriceId: "price_source",
      sourceProductId: "prod_source",
      sourceAmountMinor: 1000n,
      targetPriceId: "price_target",
      targetProductId: "prod_target",
      targetAmountMinor: 2000n,
      currency: "usd",
      taxTreatment: "exclusive" as const,
      prorationDate: 150,
      periodStartsAt: 100,
      periodEndsAt: 200,
      now: new Date(150000),
      authorizedDiscountIds: [],
    },
  };
}

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
it.effect("stops dependent receipt reads after upgrade verification is interrupted", () =>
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
    const f = fixture({
      beforeResponse: async (pathname) => {
        if (pathname !== "/v1/invoice_payments") return;
        markEntered();
        await release;
      },
      afterBodyRead: (pathname) => {
        if (pathname === "/v1/invoice_payments") markConsumed();
      },
    });
    let accepted = false;
    const verification = yield* verifyUpgradeInvoice(f.options).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          accepted = true;
        }),
      ),
      Effect.forkChild,
    );
    const exit = yield* Effect.gen(function* () {
      yield* Effect.promise(() => entered);
      yield* Fiber.interrupt(verification);
      return yield* Fiber.await(verification);
    }).pipe(Effect.ensuring(Effect.sync(() => releaseResponse())));
    yield* Effect.promise(() => consumed);
    // The HTTP double has no I/O or retry timers. Drain SDK Promise continuations
    // after body consumption, including an abandoned async verifier's next request.
    yield* Effect.promise(() => setImmediate());
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isFalse(accepted);
    assert.notInclude(f.requests, "/v1/charges/ch_test");
  }),
);

it.effect("verifies native upgrade prorations and keeps source attribution", () =>
  Effect.gen(function* () {
    const f = fixture();
    const result = yield* verifyUpgradeInvoice(f.options);
    assert.strictEqual(result?.total, 500n);
    assert.deepStrictEqual(
      result?.lineEvidence.find((line) => line.lineId === "il_credit"),
      {
        lineId: "il_credit",
        operationId: "source",
        assignmentId: "assignment",
        subscriptionId: "sub_test",
        subscriptionItemId: "si_test",
        priceId: "price_source",
        periodStartsAt: new Date(150000).toISOString(),
        periodEndsAt: new Date(200000).toISOString(),
        proration: true,
      },
    );
  }),
);

// @lat: [[stripe#Payment coverage evidence]]
it.effect("rejects duplicate settlement evidence on a later SDK page", () =>
  Effect.gen(function* () {
    let page = 0;
    const transaction = {
      id: "cbtxn_duplicate",
      customer: "cus_test",
      invoice: "in_other",
      livemode: false,
    };
    const f = fixture({
      beforeResponse: async (pathname) => {
        if (pathname !== "/v1/customers/cus_test/balance_transactions") return;
        page += 1;
        f.responses[pathname] = {
          object: "list",
          data: [transaction],
          has_more: page === 1,
          url: pathname,
        };
      },
    });
    const result = yield* Effect.result(verifyUpgradeInvoice(f.options));
    assert.strictEqual(page, 2);
    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
    assert.notInclude(f.requests, "/v1/invoice_payments");
    assert.notInclude(f.requests, "/v1/charges/ch_test");
  }),
);

it.effect("verifies the causally bound invoice without a redundant metadata snapshot", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.responses["/v1/invoices/in_upgrade"] = {
      ...f.invoice,
      parent: {
        ...f.invoice.parent,
        subscription_details: {
          ...f.invoice.parent.subscription_details,
          metadata: {},
        },
      },
    };
    assert.strictEqual((yield* verifyUpgradeInvoice(f.options))?.total, 500n);
  }),
);

for (const status of ["open", "draft"]) {
  it.effect(`keeps ${status} upgrade settlement pending`, () =>
    Effect.gen(function* () {
      const f = fixture();
      f.invoice.status = status;
      assert.isUndefined(yield* verifyUpgradeInvoice(f.options));
    }),
  );
}

const invalid = [
  [
    "renewal invoice",
    (f: ReturnType<typeof fixture>) => {
      f.invoice.billing_reason = "subscription_cycle";
    },
  ],
  [
    "wrong target",
    (f: ReturnType<typeof fixture>) => {
      f.debit.pricing.price_details.price = "price_other";
    },
  ],
  [
    "wrong item",
    (f: ReturnType<typeof fixture>) => {
      f.credit.parent.subscription_item_details.subscription_item = "si_other";
    },
  ],
  [
    "wrong proration date",
    (f: ReturnType<typeof fixture>) => {
      f.credit.period.start = 151;
    },
  ],
  [
    "missing native proration",
    (f: ReturnType<typeof fixture>) => {
      f.credit.parent.subscription_item_details.proration = false;
    },
  ],
  [
    "wrong credit origin",
    (f: ReturnType<typeof fixture>) => {
      f.credit.parent.subscription_item_details.proration_details.credited_items!.invoice =
        "in_other";
    },
  ],
  [
    "wrong original period",
    (f: ReturnType<typeof fixture>) => {
      f.original.period.start = 99;
    },
  ],
  [
    "unpaid source",
    (f: ReturnType<typeof fixture>) => {
      f.sourceInvoice.status = "open";
    },
  ],
  [
    "extra invoice line",
    (f: ReturnType<typeof fixture>) => {
      f.responses["/v1/invoices/in_upgrade/lines"] = [
        f.debit,
        f.credit,
        { ...f.debit, id: "il_other" },
      ];
    },
  ],
  [
    "negative total",
    (f: ReturnType<typeof fixture>) => {
      f.invoice.total = -1;
    },
  ],
  [
    "missing finalization evidence",
    (f: ReturnType<typeof fixture>) => {
      f.responses["/v1/invoices/in_upgrade"] = { ...f.invoice, status_transitions: {} };
    },
  ],
  [
    "external paid",
    (f: ReturnType<typeof fixture>) => {
      f.invoice.amount_paid_off_stripe = 500;
    },
  ],
  [
    "paid marker without allocation",
    (f: ReturnType<typeof fixture>) => {
      f.responses["/v1/invoice_payments"] = [];
    },
  ],
  [
    "unsettled receipt",
    (f: ReturnType<typeof fixture>) => {
      f.charge.captured = false;
    },
  ],
  [
    "non-card receipt",
    (f: ReturnType<typeof fixture>) => {
      f.charge.payment_method_details.type = "us_bank_account";
    },
  ],
  [
    "debt carry-forward",
    (f: ReturnType<typeof fixture>) => {
      f.invoice.amount_paid = 0;
      f.invoice.amount_due = 0;
      f.invoice.ending_balance = 500;
      f.responses["/v1/invoice_payments"] = [];
    },
  ],
  [
    "zero obligation without source credit",
    (f: ReturnType<typeof fixture>) => {
      f.debit.amount = 0;
      f.credit.amount = 0;
      f.invoice.total = 0;
      f.invoice.amount_paid = 0;
      f.invoice.amount_due = 0;
      f.responses["/v1/invoice_payments"] = [];
    },
  ],
] as const;

for (const [name, change] of invalid) {
  it.effect(`rejects ${name}`, () =>
    Effect.gen(function* () {
      const f = fixture();
      change(f);
      const result = yield* Effect.result(verifyUpgradeInvoice(f.options));
      assert.isTrue(result._tag === "Failure");
      if (result._tag === "Failure") assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
    }),
  );
}

it.effect("accepts applied customer invoice credit, not an unused balance", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.invoice.starting_balance = -500;
    f.invoice.amount_paid = 0;
    f.invoice.amount_due = 0;
    f.responses["/v1/invoice_payments"] = [];
    f.responses["/v1/customers/cus_test/balance_transactions"] = [
      {
        id: "cbtxn_test",
        customer: "cus_test",
        invoice: "in_upgrade",
        livemode: false,
        currency: "usd",
        type: "applied_to_invoice",
        amount: 500,
      },
    ];
    assert.strictEqual((yield* verifyUpgradeInvoice(f.options))?.amountPaid, 0n);
  }),
);

it.effect("does not confuse frozen mutable metadata with source assignment identity", () =>
  Effect.gen(function* () {
    const f = fixture();
    // Future-intent cleanup can leave metadata owned by a different operation.
    f.sourceInvoice.parent.subscription_details.metadata.synza_operation_id =
      "prior_source_snapshot";
    f.invoice.parent.subscription_details.metadata.synza_operation_id = "future_intent";
    f.invoice.parent.subscription_details.metadata.synza_plan_version_id = "future_version";
    const result = yield* verifyUpgradeInvoice(f.options);
    assert.strictEqual(result?.total, 500n);
  }),
);

it.effect("accepts an authorized discount covering the upgrade obligation", () =>
  Effect.gen(function* () {
    const f = fixture();
    const discount = {
      id: "di_test",
      customer: "cus_test",
      invoice: null,
      subscription: "sub_test",
      subscription_item: null,
      source: { type: "coupon", coupon: "coupon_authorized" },
      promotion_code: null,
    };
    f.responses["/v1/invoices/in_upgrade"] = {
      ...f.invoice,
      total: 0,
      amount_paid: 0,
      amount_due: 0,
      discounts: [discount],
      total_discount_amounts: [{ discount: "di_test", amount: 500 }],
    };
    f.responses["/v1/invoices/in_upgrade/lines"] = [
      {
        ...f.debit,
        discounts: [discount],
        discount_amounts: [{ discount: "di_test", amount: 500 }],
      },
      f.credit,
    ];
    f.responses["/v1/invoice_payments"] = [];
    const result = yield* verifyUpgradeInvoice({
      ...f.options,
      authorizedDiscountIds: ["coupon_authorized"],
    });
    assert.strictEqual(result?.total, 0n);
    const unauthorized = yield* Effect.result(verifyUpgradeInvoice(f.options));
    assert.strictEqual(unauthorized._tag, "Failure");
  }),
);

it.effect("checks signed native exclusive tax without recomputing monetary proration", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.responses["/v1/invoices/in_upgrade/lines"] = [
      { ...f.debit, taxes: [{ tax_behavior: "exclusive", amount: 200 }] },
      { ...f.credit, taxes: [{ tax_behavior: "exclusive", amount: -100 }] },
    ];
    f.responses["/v1/invoices/in_upgrade"] = {
      ...f.invoice,
      total: 600,
      amount_paid: 600,
      amount_due: 600,
      total_taxes: [{ tax_behavior: "exclusive", amount: 100 }],
    };
    f.payment.amount_paid = 600;
    f.payment.amount_requested = 600;
    f.charge.amount_captured = 600;
    assert.strictEqual((yield* verifyUpgradeInvoice(f.options))?.total, 600n);
    const wrongTreatment = yield* Effect.result(
      verifyUpgradeInvoice({ ...f.options, taxTreatment: "inclusive" }),
    );
    assert.strictEqual(wrongTreatment._tag, "Failure");
    f.responses["/v1/invoices/in_upgrade"] = {
      ...f.invoice,
      total: 600,
      amount_paid: 600,
      amount_due: 600,
      total_taxes: [{ tax_behavior: "exclusive", amount: 99 }],
    };
    assert.strictEqual((yield* Effect.result(verifyUpgradeInvoice(f.options)))._tag, "Failure");
  }),
);

it.effect("accepts an issued pre-payment invoice credit", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.invoice.pre_payment_credit_notes_amount = 500;
    f.invoice.amount_paid = 0;
    f.invoice.amount_due = 0;
    f.responses["/v1/invoice_payments"] = [];
    f.responses["/v1/credit_notes"] = [
      {
        id: "cn_test",
        invoice: "in_upgrade",
        customer: "cus_test",
        livemode: false,
        currency: "usd",
        status: "issued",
        post_payment_amount: 0,
        out_of_band_amount: 0,
        refunds: [],
        customer_balance_transaction: null,
        pre_payment_amount: 500,
        total: 500,
      },
    ];
    assert.strictEqual((yield* verifyUpgradeInvoice(f.options))?.amountPaid, 0n);
  }),
);

it.effect("credits a prior accepted upgrade's positive native proration line", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.sourceInvoice.billing_reason = "subscription_update";
    f.original.parent.subscription_item_details.proration = true;
    f.original.period.start = 125;
    assert.strictEqual((yield* verifyUpgradeInvoice(f.options))?.total, 500n);
    f.original.period.start = 151;
    assert.strictEqual((yield* Effect.result(verifyUpgradeInvoice(f.options)))._tag, "Failure");
  }),
);

it.effect("accepts zero net collection explained by a funded native source proration credit", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.debit.amount = 1;
    f.credit.amount = -1;
    f.invoice.total = 0;
    f.invoice.amount_paid = 0;
    f.invoice.amount_due = 0;
    f.responses["/v1/invoice_payments"] = [];
    const options = { ...f.options, sourceAmountMinor: 2000n, targetAmountMinor: 2001n };
    assert.strictEqual((yield* verifyUpgradeInvoice(options))?.total, 0n);
    f.credit.parent.subscription_item_details.proration_details.credited_items!.invoice =
      "in_unfunded";
    assert.strictEqual((yield* Effect.result(verifyUpgradeInvoice(options)))._tag, "Failure");
  }),
);
