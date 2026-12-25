import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect, Fiber, Latch, Option } from "effect";
import { createJazz, sqlite } from "jazz-tools/backend";
import type { JazzDb } from "jazz-tools/effect";
import { Jazz, JazzError, JazzWriteRejected } from "jazz-tools/effect";
import { vi } from "vitest";

import type { StripeAuthenticationAction } from "@synza/stripe";
import { createSynza } from "synza";
import type { PaymentProvider } from "synza";
import { plan } from "synza/catalog";
import { createSynzaClient } from "synza/client";
import { createSynza as createEffect } from "synza/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { syncCatalog } from "../../../synza/src/catalog/publication.ts";
import { prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { deleteCustomer, upsertCustomer } from "../../../synza/src/customer/operations.ts";
import { report } from "../../../synza/src/entitlement/usage.ts";
import { subscribe } from "../../../synza/src/subscription/operations.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import {
  accepted,
  authorityContext,
  checkout,
  go,
  input,
  setupPlanChange,
  usage,
} from "../api/checkout.ts";

const direct = { customerId: input.customerId, planId: input.planId, intervalCount: 3 };

// @lat: [[stripe#Remote execution and local acceptance]]
it.each([false, true])("keeps Checkout open only on uncertain refusal: retry=%s", async (retry) => {
  const { billing, state, observer, calls, close } = await setupPlanChange();
  try {
    state.reject = true;
    state.retry = retry;
    await expect(billing.subscribe(input)).rejects.toMatchObject({
      code: retry ? "OUTCOME_UNKNOWN" : "CONFLICT",
    });
    expect(
      await observer.all(app.synza_subscription.where({ billingInterval: "month" })),
    ).toMatchObject([{ phase: retry ? "pending" : "closed", activatedAt: null }]);
    expect(calls.filter((call) => call === "POST /v1/checkout/sessions")).toHaveLength(
      retry ? 2 : 1,
    );
  } finally {
    await close();
  }
});

// @lat: [[stripe#Currency changes]]
for (const currency of ["eur", "usd"] as const) {
  it.effect(`serializes ${currency} Checkout against a USD Start in another Group`, () =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const first = checkout();
      const second = checkout();
      second.session.id = "cs_extra";
      second.state.price = () => "price_extra";
      const extra = plan({
        id: "extra",
        group: "extra",
        prices: [{ interval: "month", amount: 5 }],
        includes: [],
      });
      const initial = authorityContext(
        right,
        prepareCatalog(first.options.plans, "usd"),
        first.options,
      );
      const catalog = prepareCatalog([extra], currency);
      const current = authorityContext(left, catalog, second.options);
      yield* syncCatalog(initial);
      yield* syncCatalog(current);
      yield* upsertCustomer(initial, { id: "org", upsertProviderCustomer: true });
      first.calls.length = second.calls.length = 0;
      const winner = subscribe(initial, input).pipe(
        Effect.map((result) => assert.strictEqual(result.status, "interaction_required")),
      );
      const racing = authorityContext(beforeFirstCommit(left, winner), catalog, second.options);
      const request = { ...input, planId: "extra", intervalCount: 1 };
      const selection = subscribe(racing, request);
      if (currency === "eur") {
        assert.strictEqual((yield* Effect.flip(selection))._tag, "SubscriptionConflict");
        assert.isEmpty(second.calls);
      } else {
        assert.strictEqual((yield* selection).status, "interaction_required");
        assert.deepStrictEqual(second.calls, ["POST /v1/checkout/sessions"]);
      }
      const pending = yield* left.all(app.synza_subscription.where({ phase: "pending" }));
      assert.lengthOf(pending, currency === "eur" ? 1 : 2);
      assert.lengthOf(yield* left.all(app.synza_stripe_subscription), pending.length);

      // The original payment remains usable without its declaration in the new Catalog.
      const changed = authorityContext(left, catalog, first.options);
      assert.strictEqual((yield* subscribe(changed, input)).status, "interaction_required");
      assert.deepStrictEqual(first.calls, [
        "POST /v1/checkout/sessions",
        "GET /v1/checkout/sessions/cs_one",
      ]);
      if (currency === "eur") {
        first.session.status = "expired";
        assert.strictEqual((yield* Effect.flip(subscribe(changed, input)))._tag, "PaymentRequired");
        assert.strictEqual((yield* subscribe(current, request)).status, "interaction_required");
      }
    }),
  );
}

// @lat: [[stripe#Operation identity and correlation]]
it.effect("cannot overwrite a Checkout Invoice claimed during creation Invoice delivery", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { options, calls, event, pay, session, subscription, invoice } = checkout();
    const catalog = prepareCatalog(options.plans, "usd");
    const ctx = authorityContext(right, catalog, options);
    yield* syncCatalog(ctx);
    yield* upsertCustomer(ctx, { id: "org", upsertProviderCustomer: true });
    yield* subscribe(ctx, input);
    const settled = structuredClone(pay());
    session.invoice = null;
    Object.assign(subscription, { latest_invoice: null });
    assert.deepStrictEqual(yield* subscribe(ctx, input), accepted);
    yield* report(ctx, usage);
    const [original] = yield* right.all(app.synza_stripe_subscription);
    assert.isNull(original.stripeStartInvoiceId);
    const grants = yield* right.all(app.synza_entitlement.orderBy("id"));
    const activity = yield* right.all(app.synza_activity_log.orderBy("id"));
    const notify = () => Effect.die("Unexpected notification");
    const winner = ctx.provider.webhook(event("checkout.session.completed", settled), notify);
    const gated = beforeFirstCommit(left, winner);
    calls.length = 0;
    // Let the Session claim its Invoice after the other delivery reads Stripe.
    const racing = options.provider.connect(
      {
        ...left,
        serializableTransaction: (body) =>
          (calls.length ? gated : left).serializableTransaction(body),
      },
      app,
      catalog,
    );
    const other = event("invoice.paid", { ...invoice, id: "in_other" });
    assert.strictEqual(
      (yield* Effect.flip(racing.webhook(other, notify)))._tag,
      "SubscriptionUnknown",
    );
    assert.deepStrictEqual(yield* left.all(app.synza_stripe_subscription), [
      {
        ...original,
        stripeStartInvoiceId: invoice.id,
        observationRevision: original.observationRevision + 1,
      },
    ]);
    const receipts = yield* left.all(app.synza_stripe_webhook_event.orderBy("eventType"));
    assert.deepStrictEqual(
      receipts.map((row) => [row.eventType, row.status]),
      [
        ["checkout.session.completed", "processed"],
        ["invoice.paid", "failed"],
      ],
    );
    assert.isEmpty(yield* left.all(app.synza_stripe_invoice));
    assert.deepStrictEqual(yield* left.all(app.synza_entitlement.orderBy("id")), grants);
    assert.deepStrictEqual(yield* left.all(app.synza_activity_log.orderBy("id")), activity);
  }),
);

// @lat: [[subscription#Subscription results]]
it("reports a safe reason for blocked finalization without starting another payment", async () => {
  const { billing, close, invoice, subscription, calls } = await setupPlanChange();
  try {
    subscription.status = "incomplete";
    invoice.status = "draft";
    invoice.last_finalization_error = { type: "api_error" };
    expect(await billing.subscribe(direct)).toEqual({
      status: "pending",
      paymentUrl: null,
      reason: "provider",
    });
    expect(await billing.subscribe(input)).toEqual({
      status: "pending",
      paymentUrl: null,
      reason: "provider",
    });
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[subscription#New subscriptions#Activation]]
it("accepts a paid Direct Start, replaces Free once and preserves later usage", async () => {
  const { billing, close, calls, observer, state, notices } = await setupPlanChange();
  try {
    await billing.report({ ...usage, amount: 6 });
    calls.length = 0;
    expect(await billing.subscribe(direct)).toEqual(accepted);
    expect(state.request.get("payment_behavior")).toBe("allow_incomplete");
    expect(state.request.has("default_payment_method")).toBe(false);
    expect(state.request.get("items[0][price]")).toBe("price_go");
    const rows = await observer.all(app.synza_subscription);
    expect(rows).toHaveLength(2);
    const paid = rows.find((row) => row.endedAt === null)!;
    expect(paid).toMatchObject({
      id: state.request.get("metadata[synza_subscription_id]"),
      billingInterval: "month",
      billingIntervalCount: 3,
      phase: "accepted",
      eligibility: "eligible",
    });
    expect(rows.find((row) => row.id === paid.sourceAssignmentId)?.endedAt).toEqual(
      paid.activatedAt,
    );
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      {
        id: paid.id,
        currentAssignmentId: paid.id,
        stripeSubscriptionId: "sub_one",
        stripeStartInvoiceId: "in_one",
      },
    ]);
    expect(await billing.check({ ...usage, required: 100 })).toEqual({
      allowed: true,
      balance: { remaining: 100n },
    });
    await billing.report({ ...usage, amount: 7 });
    const before = [...calls];
    expect(await billing.subscribe(input)).toEqual(accepted);
    expect(calls).toEqual(before);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "go", billingStatus: "active", intervalCount: 3 },
    ]);
    expect((await billing.check({ ...usage, required: 100 })).balance).toEqual({ remaining: 93n });
    expect(
      await observer.all(app.synza_activity_log.where({ kind: "subscription.replaced" })),
    ).toHaveLength(1);
    expect(notices).toEqual(["customer.updated", "customer.updated"]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Subscription command decisions#Eligibility, payment and uncertainty]]
it("keeps Free spendable until Direct Start has an exclusively owned paid Invoice", async () => {
  const fixture = await setupPlanChange();
  const { billing, close, calls, subscription, invoice, notices, observer } = fixture;
  try {
    subscription.status = "incomplete";
    invoice.status = "open";
    const before = await observer.all(app.synza_activity_log.orderBy("id"));
    notices.length = calls.length = 0;
    expect((await billing.subscribe(direct)).status).toBe("interaction_required");
    await expect(
      billing.subscribe({ ...direct, planId: "plus", interval: "month" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await billing.report(usage)).toEqual({ success: true, consumed: 1n });
    expect((await billing.subscribe(input)).status).toBe("interaction_required");
    const customer = await billing.getCustomer({ id: "org" });
    expect(customer?.subscriptions).toMatchObject([{ phase: "assigned", planId: "free" }]);
    expect(customer?.entitlements).toMatchObject([{ featureId: "credits", remaining: 9n }]);
    expect((await billing.listCustomers({ planIds: ["free"] })).data).toEqual([customer]);
    expect((await billing.listCustomers({ planIds: ["go"] })).total).toBe(0);
    expect(await observer.all(app.synza_activity_log.orderBy("id"))).toEqual(before);
    expect(notices).toEqual([]);
    // @lat: [[stripe#Operation identity and correlation]]
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeStartInvoiceId: invoice.id },
    ]);
    const continuation = calls.length;
    invoice.status = "paid";
    subscription.status = "active";
    for (const role of ["stripeStartInvoiceId", "stripeReplacementInvoiceId"] as const) {
      const repair = await fixture.claimInvoice(role, invoice.id);
      const disputed = await fixture.subscriptionState();
      await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect(await fixture.subscriptionState()).toEqual(disputed);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
      expect(notices).toEqual([]);
      await repair();
    }
    expect(await billing.subscribe(direct)).toEqual(accepted);
    expect(calls.slice(continuation).filter((call) => call.startsWith("POST"))).toEqual([]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    expect(notices).toEqual(["customer.updated"]);
    expect(
      calls.filter(
        (call) => call.startsWith("POST /v1/subscriptions") || call.startsWith("POST /v1/checkout"),
      ),
    ).toEqual(["POST /v1/subscriptions"]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("continues authentication on the original Invoice after a default change", async () => {
  const { billing, close, calls, subscription, invoice, state, intent } = await setupPlanChange();
  try {
    subscription.status = "incomplete";
    invoice.status = "open";
    const action = await billing.subscribe(direct);
    expect(action).toEqual({
      status: "interaction_required",
      paymentUrl: null,
      requiredAction: {
        type: "use_stripe_sdk",
        clientSecret: intent.client_secret,
        paymentIntentId: intent.id,
      },
    });
    const sdk = createSynzaClient<typeof billing>();
    type Browser = Awaited<ReturnType<typeof sdk.subscribe>>;
    expectTypeOf<
      Extract<Browser, { requiredAction: unknown }>["requiredAction"]
    >().toEqualTypeOf<StripeAuthenticationAction>();
    expectTypeOf<typeof action>().toEqualTypeOf<Browser>();
    expect((await billing.check({ ...usage, required: 11 })).balance).toEqual({ remaining: 10n });
    calls.length = 0;
    state.method = "";
    intent.status = "processing";
    expect(await billing.subscribe(input)).toEqual({ status: "pending", paymentUrl: null });
    invoice.status = "paid";
    subscription.status = "active";
    expect(await billing.subscribe(input)).toEqual(accepted);
    expect(calls.some((call) => call.startsWith("POST") || call.includes("/customers/"))).toBe(
      false,
    );
  } finally {
    await close();
  }
});

// @lat: [[stripe#Payment route selection]]
for (const reason of ["forced", "legacy", "missing"]) {
  it(`uses Checkout for ${reason} and continues the bound Session`, async () => {
    const { billing, close, calls, state, session, pay } = await setupPlanChange();
    try {
      if (reason === "legacy") state.legacy = "card_legacy";
      if (reason === "missing") state.method = "";
      const interaction = { status: "interaction_required", paymentUrl: session.url };
      expect(await billing.subscribe({ ...input, forceCheckout: reason === "forced" })).toEqual(
        interaction,
      );
      if (reason === "forced") expect(calls).not.toContain("GET /v1/customers/cus_org");
      expect(state.request.get("subscription_data[metadata][synza_subscription_id]")).toBe(
        session.client_reference_id,
      );
      expect(session.client_reference_id).not.toBe("");
      calls.length = 0;
      state.legacy = null;
      state.method = "card";
      expect(await billing.subscribe(direct)).toEqual(interaction);
      await expect(
        billing.subscribe({ ...direct, planId: "plus", interval: "year", intervalCount: 1 }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      pay();
      expect(await billing.subscribe(direct)).toEqual(accepted);
      expect(calls.some((call) => call.startsWith("POST") || call.includes("/customers/"))).toBe(
        false,
      );
    } finally {
      await close();
    }
  });
}

// @lat: [[runtime#Package-integration interfaces]]
it("preserves providers with only subscription observations and refuses unsupported paid execution", async () => {
  const { options, calls, jazz, observer, billing: creator, close } = await setupPlanChange();
  const provider: PaymentProvider<StripeAuthenticationAction> = {
    ...options.provider,
    connect(...args) {
      const ops = options.provider.connect(...args);
      return { ...ops, subscription: { observations: ops.subscription.observations } };
    },
  };
  const billing = createSynza({
    ...options,
    provider,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    calls.length = 0;
    expect(await billing.subscribe({ customerId: "org", planId: "free" })).toEqual(accepted);
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(calls).toEqual([]);
    expect(await creator.subscribe(direct)).toEqual(accepted);
    await creator.report(usage);
    const grants = await observer.all(app.synza_entitlement.orderBy("id"));
    calls.length = 0;
    expect(await billing.subscribe(direct)).toEqual(accepted);
    expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(calls).toEqual([]);
  } finally {
    await billing.close();
    await close();
  }
});

function retryAfter(db: JazzDb, change: Effect.Effect<void, unknown>): JazzDb {
  const rejected = new JazzWriteRejected({
    transactionId: "tx",
    code: "serialization_conflict",
    reason: "concurrent selection",
  });
  let first = true;
  return {
    ...db,
    serializableTransaction: (body) =>
      db
        .serializableTransaction((tx) =>
          body(tx).pipe(Effect.tap(() => (first ? Effect.fail(rejected) : Effect.void))),
        )
        .pipe(
          Effect.tapError((error) => {
            if (error !== rejected) return Effect.void;
            first = false;
            return Effect.orDie(change);
          }),
        ),
  };
}

// @lat: [[authorization#Host boundary]]
it.effect("rejects a Start retry for a replacement Customer with the same empty assignments", () =>
  Effect.gen(function* () {
    const db = yield* memoryDatabase({ app, permissions });
    const { options, calls } = checkout();
    const catalog = prepareCatalog([go], "usd");
    const ctx = authorityContext(db, catalog, options);
    yield* syncCatalog(ctx);
    const customer = { id: direct.customerId };
    yield* upsertCustomer(ctx, customer);
    const [original] = yield* db.all(app.synza_customer);
    calls.length = 0;
    const replace = Effect.gen(function* () {
      yield* deleteCustomer(ctx, customer);
      yield* upsertCustomer(ctx, customer);
    });
    const racing = authorityContext(retryAfter(db, replace), catalog, options);
    const failure = yield* Effect.flip(subscribe(racing, direct));
    assert.strictEqual(failure._tag, "SubscriptionConflict");
    const [replacement] = yield* db.all(app.synza_customer);
    assert.notStrictEqual(replacement.id, original.id);
    assert.isEmpty(calls);
    assert.isEmpty(yield* db.all(app.synza_stripe_customer));
    assert.isEmpty(yield* db.all(app.synza_subscription));
    assert.isEmpty(yield* db.all(app.synza_stripe_subscription));
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[authorization#Host boundary]]
it.effect("does not turn Free reselection into cancellation of a competing paid Start", () =>
  Effect.gen(function* () {
    const db = yield* memoryDatabase({ app, permissions });
    const { options, calls } = checkout();
    const catalog = prepareCatalog(options.plans, "usd");
    const ctx = authorityContext(db, catalog, options);
    yield* syncCatalog(ctx);
    yield* upsertCustomer(ctx, { id: "org", upsertProviderCustomer: true });
    const snapshot = Effect.gen(function* () {
      return {
        subscriptions: yield* db.all(app.synza_subscription.orderBy("id")),
        bindings: yield* db.all(app.synza_stripe_subscription.orderBy("id")),
        grants: yield* db.all(app.synza_entitlement.orderBy("id")),
      };
    });
    let before: Effect.Success<typeof snapshot> | undefined;
    const winner = Effect.gen(function* () {
      assert.deepStrictEqual(yield* subscribe(ctx, direct), accepted);
      yield* report(ctx, usage);
      before = yield* snapshot;
      const active = before.subscriptions.filter((row) => !row.endedAt);
      assert.lengthOf(active, 1);
      assert.deepInclude(active[0], {
        phase: "accepted",
        billingInterval: "month",
        accessEndsAt: null,
      });
      assert.deepInclude(
        before.grants.find((grant) => grant.subscriptionId === active[0].id),
        {
          balance: 99n,
        },
      );
      calls.length = 0;
    });
    const racing = authorityContext(retryAfter(db, winner), catalog, options);
    const failure = yield* Effect.flip(subscribe(racing, { customerId: "org", planId: "free" }));
    assert.strictEqual(failure._tag, "SubscriptionConflict");
    assert.isEmpty(calls);
    assert.deepStrictEqual(yield* snapshot, before);
  }),
);

// @lat: [[authorization#Host boundary]]
it.effect("does not turn inspection into creation when the payment closes during a retry", () =>
  Effect.gen(function* () {
    const db = yield* memoryDatabase({ app, permissions });
    const { options, session, calls } = checkout();
    const catalog = prepareCatalog(options.plans, "usd");
    const ctx = authorityContext(db, catalog, options);
    yield* syncCatalog(ctx);
    yield* upsertCustomer(ctx, { id: "org", upsertProviderCustomer: true });
    yield* subscribe(ctx, input);
    const [original] = yield* db.all(app.synza_subscription.where({ phase: "pending" }));
    const grants = yield* db.all(app.synza_entitlement);
    calls.length = 0;
    const racing = retryAfter(
      db,
      Effect.gen(function* () {
        session.status = "expired";
        assert.strictEqual((yield* Effect.flip(subscribe(ctx, input)))._tag, "PaymentRequired");
      }),
    );
    const failure = yield* Effect.flip(
      subscribe(authorityContext(racing, catalog, options), input),
    );
    assert.deepStrictEqual(calls, ["GET /v1/checkout/sessions/cs_one"]);
    assert.strictEqual(failure._tag, "SubscriptionConflict");
    assert.deepStrictEqual(
      yield* db.all(app.synza_subscription.where({ billingInterval: "month" })),
      [{ ...original, phase: "closed" }],
    );
    assert.deepStrictEqual(yield* db.all(app.synza_entitlement), grants);
  }),
);

// @lat: [[authorization#Host boundary]]
it("does not dispatch Direct if Checkout replaced the source during routing", async () => {
  const fixture = await setupPlanChange();
  const { billing, state, close, pay, calls, session, subscriptionState: snapshot } = fixture;
  let winner: Awaited<ReturnType<typeof snapshot>> | undefined;
  try {
    state.beforePreference = async () => {
      await billing.subscribe(input);
      pay();
      expect(await billing.subscribe(input)).toEqual(accepted);
      winner = await snapshot();
      calls.length = 0;
    };
    await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls).toEqual([]);
    const after = await snapshot();
    expect(after).toEqual(winner);
    expect(after.assignments.filter((row) => !row.endedAt)).toMatchObject([
      { id: session.client_reference_id, phase: "accepted", billingInterval: "month" },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("inspects the winning Checkout instead of dispatching Direct after preference lookup", async () => {
  const { billing, state, close, session, calls, observer } = await setupPlanChange();
  try {
    calls.length = 0;
    state.beforePreference = async () => {
      expect((await billing.subscribe(input)).paymentUrl).toBe(session.url);
    };
    expect(await billing.subscribe(direct)).toEqual({
      status: "interaction_required",
      paymentUrl: session.url,
    });
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /v1/customers",
      "POST /v1/checkout/sessions",
    ]);
    expect(await observer.all(app.synza_subscription.where({ phase: "pending" }))).toMatchObject([
      { id: session.client_reference_id },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("only the accepted reservation creator dispatches when two clients race", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { options, calls, session } = checkout();
    const catalog = prepareCatalog(options.plans, "usd");
    const context = (db: JazzDb) => authorityContext(db, catalog, options);
    yield* syncCatalog(context(left));
    yield* upsertCustomer(context(left), { id: "org", upsertProviderCustomer: true });
    calls.length = 0;
    const winner = Effect.gen(function* () {
      const response = yield* subscribe(context(right), input);
      assert.strictEqual(response.paymentUrl, session.url);
    });
    const result = yield* subscribe(context(beforeFirstCommit(left, winner)), input);
    assert.strictEqual(result.paymentUrl, session.url);
    assert.lengthOf(
      calls.filter((call) => call.startsWith("POST")),
      1,
    );
    const pending = Option.getOrThrow(
      yield* left.one(app.synza_subscription.where({ phase: "pending" })),
    );
    assert.strictEqual(pending.id, session.client_reference_id);
    assert.lengthOf(yield* left.all(app.synza_entitlement), 1);
  }),
);

// @lat: [[allowance#Reset and lifecycle ordering]]
it.effect("retries a Free Report against the paid assignment when activation commits first", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { options, calls, pay } = checkout();
    const catalog = prepareCatalog(options.plans, "usd");
    const context = (db: JazzDb) => authorityContext(db, catalog, options);
    yield* syncCatalog(context(left));
    yield* upsertCustomer(context(left), { id: "org", upsertProviderCustomer: true });
    calls.length = 0;
    yield* subscribe(context(left), input);
    yield* report(context(left), { ...usage, amount: 6 });
    const [source] = yield* left.all(app.synza_entitlement);
    assert.strictEqual(source.balance, 4n);
    const session = pay();
    const activate = Effect.gen(function* () {
      assert.deepStrictEqual(yield* subscribe(context(right), input), accepted);
    });
    const result = yield* report(context(beforeFirstCommit(left, activate)), {
      ...usage,
      amount: 3,
    });
    assert.deepStrictEqual(result, { success: true, consumed: 3n });
    const grants = yield* right.all(app.synza_entitlement);
    assert.lengthOf(grants, 2);
    assert.deepInclude(grants, source);
    assert.strictEqual(
      grants.find((row) => row.subscriptionId === session.client_reference_id)?.balance,
      97n,
    );
    assert.deepStrictEqual(
      calls.filter((call) => call.startsWith("POST")),
      ["POST /v1/checkout/sessions"],
    );
  }),
);

// @lat: [[storage#Jazz transaction acceptance]]
it.effect("dispatches Direct only after Jazz confirms the reservation", () =>
  Effect.gen(function* () {
    const db = yield* memoryDatabase({ app, permissions });
    const { options, calls } = checkout();
    const catalog = prepareCatalog(options.plans, "usd");
    const ctx = authorityContext(db, catalog, options);
    yield* syncCatalog(ctx);
    yield* upsertCustomer(ctx, { id: "org", upsertProviderCustomer: true });
    calls.length = 0;
    const reserved = yield* Latch.make();
    const confirm = yield* Latch.make();
    // Withhold the accepted result at the Jazz Effect boundary.
    const delayed: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction(body).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              if (Option.isSome(yield* db.one(app.synza_stripe_subscription))) {
                yield* reserved.open;
                yield* confirm.await;
              }
            }),
          ),
        ),
    };
    const pending = yield* Effect.forkChild(
      subscribe(authorityContext(delayed, catalog, options), direct),
    );
    yield* reserved.await;
    assert.isUndefined(pending.pollUnsafe());
    assert.isEmpty(calls.filter((call) => call.startsWith("POST")));
    yield* confirm.open;
    assert.deepStrictEqual(yield* Fiber.join(pending), accepted);
    assert.deepStrictEqual(
      calls.filter((call) => call.startsWith("POST")),
      ["POST /v1/subscriptions"],
    );
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
for (const stage of ["reservation", "activation"]) {
  it.effect(`never dispatches again after losing the ${stage} verdict`, () =>
    Effect.gen(function* () {
      const db = yield* memoryDatabase({ app, permissions });
      const { options, calls } = checkout();
      const catalog = prepareCatalog(options.plans, "usd");
      const ctx = authorityContext(db, catalog, options);
      yield* syncCatalog(ctx);
      yield* upsertCustomer(ctx, { id: "org", upsertProviderCustomer: true });
      calls.length = 0;
      const lost: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction(body).pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                const row = Option.getOrUndefined(yield* db.one(app.synza_stripe_subscription));
                if (row && (stage === "reservation" || row.currentAssignmentId))
                  return yield* new JazzError({
                    operation: "serializableTransaction",
                    cause: "lost",
                  });
              }),
            ),
          ),
      };
      const error = yield* Effect.flip(subscribe(authorityContext(lost, catalog, options), direct));
      assert.strictEqual(error._tag, "AcceptanceUnknown");
      assert.deepStrictEqual(yield* report(ctx, { ...usage, amount: 3 }), {
        success: true,
        consumed: 3n,
      });
      const assignments = yield* db.all(app.synza_subscription.orderBy("id"));
      const grants = yield* db.all(app.synza_entitlement.orderBy("id"));
      const activity = yield* db.all(app.synza_activity_log.orderBy("id"));
      const bindings = yield* db.all(app.synza_stripe_subscription);
      const before = [...calls];
      if (stage === "reservation")
        assert.strictEqual((yield* Effect.flip(subscribe(ctx, input)))._tag, "StartUnknown");
      else {
        assert.deepStrictEqual(yield* subscribe(ctx, input), accepted);
        assert.deepStrictEqual(calls, before);
      }
      assert.deepStrictEqual(yield* db.all(app.synza_subscription.orderBy("id")), assignments);
      assert.deepStrictEqual(yield* db.all(app.synza_entitlement.orderBy("id")), grants);
      assert.deepStrictEqual(yield* db.all(app.synza_activity_log.orderBy("id")), activity);
      assert.deepStrictEqual(yield* db.all(app.synza_stripe_subscription), bindings);
      assert.lengthOf(assignments, 2);
      assert.lengthOf(bindings, 1);
      assert.lengthOf(grants, stage === "reservation" ? 1 : 2);
      assert.deepStrictEqual(
        activity
          .filter((row) => row.kind === "subscription.replaced")
          .map((row) => row.subscriptionId),
        stage === "reservation" ? [] : [bindings[0].id],
      );
      assert.lengthOf(
        calls.filter((call) => call.startsWith("POST")),
        stage === "reservation" ? 0 : 1,
      );
      const current = Option.getOrThrow(
        yield* db.one(app.synza_subscription.where({ phase: "accepted", endedAt: null })),
      );
      const grant = Option.getOrThrow(
        yield* db.one(app.synza_entitlement.where({ subscriptionId: current.id })),
      );
      assert.strictEqual(grant.balance, stage === "reservation" ? 7n : 97n);
      assert.strictEqual(
        bindings[0].currentAssignmentId,
        stage === "reservation" ? null : current.id,
      );
    }),
  );
}

// @lat: [[storage#Billing state]]
// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it("continues the same Checkout and failed delivery after reopening SQLite", async () => {
  const path = await mkdtemp(join(tmpdir(), "synza-start-"));
  const { options, calls, event, pay, state } = checkout();
  const notices: string[] = [];
  const open = () => {
    const jazz = createJazz({ app, permissions, store: sqlite({ path, blobs: "sqlite" }) });
    const billing = createSynza({
      ...options,
      storage: { type: "host", load: () => ({ jazz, app }) },
      on: {
        "*": ({ event }) => {
          notices.push(event.name);
        },
      },
    });
    return {
      jazz,
      billing,
      async close() {
        try {
          await billing.close();
        } finally {
          await jazz.close();
        }
      },
    };
  };
  let host = open();
  try {
    await host.billing.syncCatalog();
    await host.billing.upsertCustomer({ id: "org" });
    calls.length = 0;
    await host.billing.subscribe(input);
    const session = pay();
    notices.length = 0;
    state.failSubscription = true;
    expect((await host.billing.handler(event())).ok).toBe(false);
    const { db } = await host.jazz.createClient();
    const [receipt] = await db.all(app.synza_stripe_webhook_event);
    expect(receipt).toMatchObject({
      status: "failed",
      attemptCount: 1,
      lastFailureCode: "PROVIDER_READ",
    });
    const [binding] = await db.all(app.synza_stripe_subscription);
    expect(binding).toMatchObject({ id: session.client_reference_id, currentAssignmentId: null });
    expect(notices).toEqual([]);
    await host.close();

    host = open();
    const { db: reopened } = await host.jazz.createClient();
    expect(await reopened.all(app.synza_stripe_webhook_event)).toEqual([receipt]);
    expect(await reopened.all(app.synza_stripe_subscription)).toEqual([binding]);
    state.failSubscription = false;
    expect((await host.billing.handler(event())).status).toBe(204);
    expect(await reopened.all(app.synza_stripe_webhook_event)).toMatchObject([
      { id: receipt.id, status: "processed", attemptCount: 2, lastFailureCode: null },
    ]);
    const replacements = app.synza_activity_log.where({ kind: "subscription.replaced" });
    const activity = await reopened.all(replacements);
    expect(activity).toMatchObject([{ subscriptionId: binding.id }]);
    expect(notices).toEqual(["customer.updated", "subscription.replaced"]);
    expect(await host.billing.report({ ...usage, amount: 3 })).toEqual({
      success: true,
      consumed: 3n,
    });
    const paid = app.synza_entitlement.where({ subscriptionId: binding.id });
    const grants = await reopened.all(paid);
    expect(grants).toMatchObject([{ balance: 97n, nextResetAt: expect.any(Date) }]);
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /v1/customers",
      "POST /v1/checkout/sessions",
    ]);
    await host.close();

    host = open();
    calls.length = 0;
    expect((await host.billing.handler(event())).status).toBe(204);
    const { db: settled } = await host.jazz.createClient();
    expect(await settled.all(paid)).toEqual(grants);
    expect(await settled.all(replacements)).toEqual(activity);
    expect((await host.billing.check(usage)).balance).toEqual({ remaining: 97n });
    expect(calls).toEqual([]);
    expect(notices).toEqual(["customer.updated", "subscription.replaced"]);
  } finally {
    try {
      await host.close();
    } finally {
      await rm(path, { recursive: true, force: true });
    }
  }
});

// @lat: [[subscription#New subscriptions#Activation]]
// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it("rolls back paid grants and retries from the original reservation after Catalog removal", async () => {
  const { billing, close, observer, calls, options, pay, notices, event } = await setupPlanChange();
  const db = Jazz.fromDb(observer);
  try {
    calls.length = 0;
    await billing.subscribe(input);
    const session = pay();
    notices.length = 0;
    expect(await billing.report({ ...usage, amount: 3 })).toEqual({ success: true, consumed: 3n });
    const subscriptions = await observer.all(app.synza_subscription.orderBy("id"));
    const grants = await observer.all(app.synza_entitlement);
    const activity = await observer.all(app.synza_activity_log.orderBy("id"));
    const bindings = await observer.all(app.synza_stripe_subscription);
    expect(activity).toHaveLength(2);
    expect(grants).toMatchObject([{ balance: 7n }]);
    const { id: _id, ...copy } = (
      await observer.all(app.synza_plan_feature.where({ limit: 100n }))
    )[0];
    const duplicate = await Effect.runPromise(
      db.serializableTransaction((tx) => tx.insert(app.synza_plan_feature, copy)),
    );
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
    expect((await billing.handler(event())).ok).toBe(false);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", processedAt: null, attemptCount: 1 },
    ]);
    expect(await observer.all(app.synza_subscription.orderBy("id"))).toEqual(subscriptions);
    expect(await observer.all(app.synza_entitlement)).toEqual(grants);
    expect(await observer.all(app.synza_activity_log.orderBy("id"))).toEqual(activity);
    expect(await observer.all(app.synza_stripe_subscription)).toEqual(bindings);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 7n });
    expect(notices).toEqual([]);
    await Effect.runPromise(
      db.serializableTransaction((tx) => tx.delete(app.synza_plan_feature, duplicate.id)),
    );
    const ctx = authorityContext(db, prepareCatalog([], "usd"), options);
    expect(await Effect.runPromise(subscribe(ctx, direct))).toEqual(accepted);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    expect(await billing.report({ ...usage, amount: 12 })).toEqual({
      success: true,
      consumed: 12n,
    });
    const paid = await observer.all(app.synza_entitlement.orderBy("id"));
    expect(paid).toHaveLength(2);
    expect(paid).toContainEqual(grants[0]);
    expect(paid.find((row) => row.subscriptionId === session.client_reference_id)?.balance).toBe(
      88n,
    );
    expect((await billing.handler(event())).status).toBe(204);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "processed", attemptCount: 2, lastFailureCode: null },
    ]);
    expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(paid);
    expect(
      await observer.all(app.synza_activity_log.where({ kind: "subscription.replaced" })),
    ).toMatchObject([{ subscriptionId: session.client_reference_id }]);
    expect(notices).toEqual([]);
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /v1/customers",
      "POST /v1/checkout/sessions",
    ]);
  } finally {
    await close();
  }
});

// @lat: [[billingApi#Shared representations]]
it.effect(
  "infers the Stripe action in Effect and rejects missing or unavailable cycles before payment",
  () =>
    Effect.gen(function* () {
      const { options, calls } = checkout();
      const billing = yield* createEffect({ ...options, storage: { type: "memory" } });
      const start = billing.subscribe({ customerId: "org", planId: "go" });
      type Result = Effect.Success<typeof start>;
      expectTypeOf<
        Extract<Result, { requiredAction: unknown }>["requiredAction"]
      >().toEqualTypeOf<StripeAuthenticationAction>();
      yield* billing.syncCatalog();
      yield* billing.upsertCustomer({ id: "org" });
      calls.length = 0;
      assert.strictEqual((yield* Effect.flip(start)).code, "INVALID_INPUT");
      assert.strictEqual(
        (yield* Effect.flip(billing.subscribe({ ...direct, interval: "year" }))).code,
        "INVALID_INPUT",
      );
      assert.isEmpty(calls);
    }),
);

// @lat: [[billingApi#Return destinations]]
it("reauthorizes existing Checkout navigation but still accepts settlement", async () => {
  const { billing, close, session, pay, calls } = await setupPlanChange();
  try {
    await billing.subscribe(input);
    session.success_url = "https://unapproved.example/";
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    pay();
    expect(await billing.subscribe(input)).toEqual(accepted);
    expect(calls.filter((call) => call === "POST /v1/checkout/sessions")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Subscription results]]
it("returns only the original authentication action or hosted Invoice to the authorized SDK", async () => {
  const { options, subscription, invoice, intent, calls } = checkout();
  const billing = createSynza({
    ...options,
    identify: () => ({ id: "org" }),
    storage: { type: "memory" },
  });
  const sdk = createSynzaClient<typeof billing>({ baseURL: "https://shop.test/synza" });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    billing.handler(new Request(url, init)),
  );
  try {
    await billing.syncCatalog();
    subscription.status = "incomplete";
    invoice.status = "open";
    const select = () => sdk.subscribe({ planId: "go", intervalCount: 3 });
    expect(await select()).toMatchObject({
      status: "interaction_required",
      paymentUrl: null,
      requiredAction: { type: "use_stripe_sdk", paymentIntentId: intent.id },
    });
    intent.status = "requires_payment_method";
    expect(await select()).toMatchObject({
      status: "interaction_required",
      paymentUrl: invoice.hosted_invoice_url,
      invoice: { invoiceId: invoice.id, totalAmount: 0 },
    });
    invoice.hosted_invoice_url = "";
    await expect(select()).rejects.toMatchObject({ code: "PAYMENT_REQUIRED" });
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
  } finally {
    vi.unstubAllGlobals();
    await billing.close();
  }
});
