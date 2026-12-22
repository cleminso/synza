import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, expect, it } from "@effect/vitest";
import { Effect, Logger } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory, sqlite } from "jazz-tools/backend";
import { Jazz, JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";
import { startLocalJazzServer } from "jazz-tools/testing";

import { createSynza } from "synza";
import { plan } from "synza/catalog";
import { createSynza as scoped } from "synza/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { publishCatalog } from "../../../synza/src/catalog/publication.ts";
import { acceptVersion, prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { subscribe } from "../../../synza/src/subscription/subscribe.ts";
import { saveCustomer } from "../../../synza/test/customer/save.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { authorityContext, checkout, input, usage, accepted, origin, go } from "./fixture.ts";

const direct = { customerId: "org", planId: "go", intervalCount: 3 } as const;

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect.each(["setup", "selection"])("joins the winning Checkout during %s", (stage) =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { options, calls, session } = checkout();
    const catalog = prepareCatalog(options.plans, "usd");
    yield* publishCatalog(authorityContext(right, catalog, options), { approve: () => true });
    const select = (db: JazzDb) => {
      const ctx = authorityContext(db, catalog, options);
      ctx.identify = ({ action }) => (action === "subscribe" ? { id: "org" } : null);
      return subscribe.execute(
        ctx,
        new Request(`${origin}/synza/api/subscribe`, { method: "POST" }),
        input,
      );
    };
    const open = { status: "interaction_required", paymentUrl: session.url } as const;
    const winner = select(right).pipe(
      Effect.map((result) => {
        assert.deepEqual(result, open);
      }),
    );
    const db = beforeFirstCommit(left, winner);
    if (stage === "selection") {
      yield* saveCustomer(left, app, { id: "org" }, catalog);
      assert.deepEqual(yield* subscribe(authorityContext(db, catalog, options), input), open);
    } else assert.deepEqual(yield* select(db), open);
    assert.lengthOf(
      calls.filter((call) => call === "POST /v1/checkout/sessions"),
      1,
    );
    const sources = yield* left.all(app.synza_subscription.where({ phase: "accepted" }));
    assert.lengthOf(sources, 1);
    const [source] = sources;
    const pending = yield* left.all(app.synza_subscription.where({ phase: "pending" }));
    assert.lengthOf(pending, 1);
    assert.deepInclude(pending[0], {
      id: session.client_reference_id,
      sourceAssignmentId: source.id,
    });
  }),
);

// @lat: [[subscription#Change currency]]
// @lat: [[stripe#Currency changes]]
it("requires verified termination and a separate Start in the new currency on the same Customer", async () => {
  const jazz = createJazz({ app, permissions, store: memory() });
  const storage = { type: "host", load: () => ({ jazz, app }) } as const;
  const { options, calls, state, item, subscription, event, invoice, intent } = checkout();
  const usd = createSynza({ ...options, storage });
  const eur = createSynza({
    ...options,
    storage,
    currency: "eur",
    plans: [
      ...options.plans,
      plan({
        id: "other",
        group: "other",
        prices: [{ interval: "month", intervalCount: 3, amount: 20 }],
      }),
    ],
  });
  const other = { ...direct, planId: "other" };
  try {
    item.current_period_end = 4100000000;
    await usd.publishCatalog({ approve: () => true });
    await usd.upsertCustomer({ id: "org" });
    expect(await usd.subscribe(direct)).toEqual(accepted);
    await usd.report(usage);
    const source = subscription.metadata.synza_subscription_id;
    state.price = (body) => (body.get("unit_amount") === "1000" ? "price_eur" : "price_other");
    expect((await eur.publishCatalog({ approve: () => true })).status).toBe("complete");
    calls.length = 0;
    await expect(eur.subscribe(other)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await eur.check(usage)).balance).toEqual({ remaining: 99n });
    expect(calls).toEqual([]);

    expect(await usd.cancel({ customerId: "org", planId: "go" })).toEqual({ status: "scheduled" });
    calls.length = 0;
    await expect(eur.subscribe(other)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(eur.subscribe(direct)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls).toEqual([]);
    subscription.status = "canceled";
    expect((await usd.handler(event("customer.subscription.deleted", subscription))).status).toBe(
      204,
    );
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
    expect((await eur.check(usage)).balance).toEqual({ remaining: 10n });

    state.refuseDirect = true;
    await expect(eur.subscribe(direct)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await eur.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "free" },
    ]);
    expect(await jazz.db.all(app.synza_subscription.where({ id: source }))).toMatchObject([
      { endedAt: expect.any(Date) },
    ]);
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual(["POST /v1/subscriptions"]);
    state.refuseDirect = false;
    Object.assign(subscription, {
      id: "sub_eur",
      status: "active",
      currency: "eur",
      cancel_at: null,
      cancel_at_period_end: false,
    });
    Object.assign(invoice, { id: "in_eur", currency: "eur" });
    invoice.parent.subscription_details.subscription = subscription.id;
    Object.assign(invoice.payments.data[0], {
      id: "inpay_eur",
      invoice: invoice.id,
      currency: "eur",
    });
    Object.assign(intent, { id: "pi_eur", currency: "eur" });
    item.id = "si_eur";
    item.price.id = "price_eur";
    expect(await eur.subscribe(direct)).toEqual(accepted);
    expect(Object.fromEntries(state.request)).toMatchObject({
      customer: "cus_org",
      "items[0][price]": "price_eur",
    });
    expect(subscription.metadata.synza_subscription_id).not.toBe(source);
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /v1/subscriptions",
      "POST /v1/subscriptions",
    ]);
    expect((await eur.check(usage)).balance).toEqual({ remaining: 100n });
    expect(await jazz.db.all(app.synza_stripe_customer)).toMatchObject([
      { stripeCustomerId: "cus_org" },
    ]);
  } finally {
    await eur.close();
    await usd.close();
    await jazz.close();
  }
});

// @lat: [[stripe#Payment route selection]]
it("does not infer Checkout or reserve payment after preference lookup fails", async () => {
  const { options, calls, state } = checkout();
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org", upsertProviderCustomer: true });
    calls.length = 0;
    state.reject = true;
    await expect(billing.subscribe({ ...input, forceCheckout: false })).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });
    expect(calls).toEqual(["GET /v1/customers/cus_org"]);
    state.reject = false;
    expect(await billing.subscribe(direct)).toEqual(accepted);
  } finally {
    await billing.close();
  }
});

// @lat: [[stripe#Payment route selection]]
it.each(["legacy", "missing"])(
  "uses Checkout for %s preference without binding an unusable route",
  async (scenario) => {
    const { options, state, calls, session } = checkout();
    if (scenario === "legacy") state.legacy = "card_old";
    else state.method = "";
    const billing = createSynza({ ...options, storage: { type: "memory" } });
    try {
      await billing.publishCatalog({ approve: () => true });
      await billing.upsertCustomer({ id: "org", upsertProviderCustomer: true });
      await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(await billing.subscribe({ ...input, forceCheckout: false })).toEqual({
        status: "interaction_required",
        paymentUrl: session.url,
      });
      expect(calls).not.toContain("POST /v1/subscriptions");
    } finally {
      await billing.close();
    }
  },
);

// @lat: [[stripe#Payment route selection]]
it("charges the implicit default without setting renewal preferences and grants a credit-settled Start once", async () => {
  const { options, state, calls } = checkout();
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org", upsertProviderCustomer: true });
    calls.length = 0;
    expect(await billing.subscribe({ ...input, forceCheckout: false })).toEqual(accepted);
    expect(state.preference.get("expand[0]")).toBe("invoice_settings.default_payment_method");
    expect(Object.fromEntries(state.request)).toMatchObject({
      customer: "cus_org",
      "items[0][price]": "price_go",
      "items[0][quantity]": "1",
      payment_behavior: "allow_incomplete",
      collection_method: "charge_automatically",
      "payment_settings[payment_method_types][0]": "card",
      "payment_settings[save_default_payment_method]": "off",
      "metadata[synza_subscription_id]": expect.any(String),
    });
    for (const key of [
      "default_payment_method",
      "default_source",
      "payment_settings[payment_method_types][1]",
    ])
      expect(state.request.has(key)).toBe(false);
    await billing.report(usage);
    expect(await billing.subscribe(input)).toEqual(accepted);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(calls).toEqual(["GET /v1/customers/cus_org", "POST /v1/subscriptions"]);
  } finally {
    await billing.close();
  }
});

// @lat: [[subscription#New subscriptions#Activation]]
it("keeps initial Free access and accepts Checkout once across command and delivery", async () => {
  const jazz = createJazz({ app, permissions, store: memory() });
  const { options, session, calls, pay, event, subscription, state } = checkout();
  const notices: string[] = [];
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
    identify: () => ({ id: "org" }),
    on: {
      "*": ({ event }) => {
        notices.push(event.name);
      },
    },
  });
  const send = (body: object) =>
    billing.handler(
      new Request(`${origin}/synza/api/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  try {
    await billing.publishCatalog({ approve: () => true });
    // @lat: [[customer#Identify HTTP requests]]
    calls.length = 0;
    expect((await send({ ...input, intervalCount: 0 })).status).toBe(400);
    expect(await billing.getCustomer({ id: "org" })).toBeNull();
    expect(notices).toEqual([]);
    expect((await send({ ...input, intervalCount: undefined })).status).toBe(400);
    expect(await billing.getCustomer({ id: "org" })).toMatchObject({
      subscriptions: [{ planId: "free" }],
    });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect(notices).toEqual(["customer.updated"]);
    expect(calls).toEqual([]);
    const open = { status: "interaction_required", paymentUrl: session.url };
    expect(await (await send(input)).json()).toEqual(open);
    expect(Object.fromEntries(state.request)).toMatchObject({
      "line_items[0][price]": "price_go",
      "line_items[0][quantity]": "1",
      mode: "subscription",
      "allowed_payment_method_types[0]": "card",
      customer: "cus_org",
    });
    expect(state.request.has("allowed_payment_method_types[1]")).toBe(false);
    const [target] = await jazz.db.all(app.synza_subscription.where({ phase: "pending" }));
    expect(session.client_reference_id).toBe(target.id);
    expect(subscription.metadata.synza_subscription_id).toBe(target.id);
    await billing.report({ ...usage, amount: 4 });
    expect(
      await billing.subscribe({ ...input, forceCheckout: false, successUrl: `${origin}/other` }),
    ).toEqual(open);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 6n });
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions.map((s) => s.planId)).toEqual([
      "free",
    ]);
    expect(notices).toEqual(["customer.updated"]);
    pay();
    expect((await billing.handler(event())).status).toBe(204);
    await billing.report(usage);
    const count = calls.length;
    expect(await billing.subscribe(input)).toEqual(accepted);
    expect((await billing.handler(event())).status).toBe(204);
    expect(calls).toHaveLength(count);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect((await billing.listCustomers()).data[0].subscriptions).toMatchObject([
      {
        planId: "go",
        intervalCount: 3,
        billingStatus: "active",
        currentPeriodEnd: new Date(200000),
      },
    ]);
    expect(notices).toEqual(["customer.updated", "customer.updated"]);
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      {
        id: target.id,
        currentAssignmentId: target.id,
        replacementSubscriptionId: null,
        stripeCheckoutSessionId: "cs_one",
        stripeInvoiceId: "in_one",
      },
    ]);
    expect(
      await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.replaced" })),
    ).toMatchObject([
      { subscriptionId: target.id, details: { interval: "month", intervalCount: 3 } },
    ]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[storage#Jazz transaction acceptance]]
it.effect.each(["same", "group", "currency"] as const)(
  "resolves competing %s Starts at the authority",
  (scenario) =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const { options, calls, session } = checkout();
      const competitor = { ...go, id: "other", group: scenario === "currency" ? "other" : "base" };
      const catalog = prepareCatalog([go], "usd");
      const other = prepareCatalog([competitor], scenario === "currency" ? "eur" : "usd");
      yield* acceptVersion(left, app, catalog.entries[0], catalog.currency);
      yield* acceptVersion(left, app, other.entries[0], other.currency);
      const { id: customerId } = yield* saveCustomer(left, app, { id: "org" });
      yield* left.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.insert(app.synza_stripe_customer, { customerId, stripeCustomerId: "cus_org" });
          for (const version of yield* tx.all(app.synza_plan_version))
            yield* tx.insert(app.synza_stripe_plan, {
              planVersionId: version.id,
              billingInterval: "month",
              billingIntervalCount: 3,
              stripeProductId: `prod_${version.planId}`,
              stripePriceId: `price_${version.planId}`,
            });
        }),
      );
      const start = (db: JazzDb, competing: boolean) =>
        subscribe(authorityContext(db, competing ? other : catalog, options), {
          ...input,
          planId: competing ? competitor.id : go.id,
        });
      const open = { status: "interaction_required", paymentUrl: session.url } as const;
      const first = start(
        beforeFirstCommit(
          left,
          Effect.map(start(right, false), (result) => {
            expect(result).toEqual(open);
          }),
        ),
        scenario !== "same",
      );
      if (scenario === "same") expect(yield* first).toEqual(open);
      else expect(yield* Effect.flip(first)).toMatchObject({ code: "CONFLICT" });
      expect(calls.filter((c) => c === "POST /v1/checkout/sessions")).toHaveLength(1);
      const [mapping] = yield* right.all(app.synza_stripe_customer.where({ customerId }));
      expect(yield* right.all(app.synza_subscription)).toMatchObject([
        { id: session.client_reference_id, customerId, phase: "pending" },
      ]);
      expect(yield* right.all(app.synza_stripe_subscription)).toMatchObject([
        { id: session.client_reference_id, stripeCustomerMappingId: mapping.id },
      ]);
    }),
);

// @lat: [[subscription#Subscription results]]
it("continues the same Direct payment through authentication and hosted recovery", async () => {
  const { options, subscription, invoice, intent, event, calls } = checkout();
  subscription.status = "incomplete";
  invoice.status = "open";
  const billing = createSynza({
    ...options,
    storage: { type: "memory" },
    identify: () => ({ id: "org" }),
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    const response = await billing.handler(
      new Request(`${origin}/synza/api/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(direct),
      }),
    );
    expect(await response.json()).toMatchObject({
      status: "interaction_required",
      paymentUrl: null,
      requiredAction: {
        type: "use_stripe_sdk",
        paymentIntentId: "pi_one",
        clientSecret: intent.client_secret,
      },
    });
    await billing.report(usage);
    intent.status = "requires_payment_method";
    invoice.total = Number.MAX_SAFE_INTEGER + 1;
    expect(await billing.subscribe(input)).toEqual({
      status: "interaction_required",
      paymentUrl: invoice.hosted_invoice_url,
    });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
    invoice.total = 0;
    invoice.status = "paid";
    subscription.status = "active";
    expect((await billing.handler(event("invoice.paid", invoice))).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    expect(
      calls.filter(
        (c) =>
          c.includes("customers/cus_org") ||
          c === "POST /v1/subscriptions" ||
          c.includes("checkout"),
      ),
    ).toEqual(["GET /v1/customers/cus_org", "POST /v1/subscriptions"]);
  } finally {
    await billing.close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("does not substitute a paid renewal for the bound unpaid creation Invoice", async () => {
  const { options, subscription, invoice, calls } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    invoice.status = "open";
    expect((await billing.subscribe(direct)).status).toBe("interaction_required");
    subscription.latest_invoice = {
      ...invoice,
      id: "in_renewal",
      billing_reason: "subscription_cycle",
      status: "paid",
    };
    expect((await billing.subscribe(input)).status).toBe("interaction_required");
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    invoice.status = "paid";
    expect(await billing.subscribe(input)).toEqual(accepted);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      {
        id: subscription.metadata.synza_subscription_id,
        stripeInvoiceId: "in_one",
        stripeSubscriptionId: "sub_one",
        currentAssignmentId: subscription.metadata.synza_subscription_id,
      },
    ]);
    expect(calls.filter((c) => c === "POST /v1/subscriptions" || c.includes("checkout"))).toEqual([
      "POST /v1/subscriptions",
    ]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[subscription#Subscription results]]
it.effect("keeps Free through blocked collection and closes only verified expiry", () =>
  Effect.gen(function* () {
    const { options, subscription, invoice, calls, event } = checkout();
    const billing = yield* scoped({ ...options, storage: { type: "memory" } });
    yield* billing.publishCatalog({ approve: () => true });
    yield* billing.upsertCustomer({ id: "org" });
    subscription.status = "active";
    invoice.status = "draft";
    invoice.last_finalization_error = { type: "api_error" };
    expect(yield* billing.subscribe(direct)).toEqual({
      status: "pending",
      paymentUrl: null,
      reason: "provider",
    });
    expect((yield* billing.check(usage)).balance).toEqual({ remaining: 10n });
    invoice.status = "open";
    subscription.status = "incomplete";
    const result = yield* billing.subscribe(input);
    if (result.status !== "interaction_required" || !result.requiredAction)
      throw new Error("Authentication required");
    expect(result.requiredAction.paymentIntentId).toBe("pi_one");
    subscription.status = "incomplete_expired";
    invoice.status = "void";
    expect(
      (yield* billing.handler(event("customer.subscription.updated", subscription))).status,
    ).toBe(204);
    expect((yield* billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect((yield* billing.subscribe(input)).status).toBe("interaction_required");
    expect(calls.filter((c) => c === "POST /v1/subscriptions")).toHaveLength(1);
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect("rejects contradictory evidence and accepts the same payment after verification", () =>
  Effect.gen(function* () {
    const { options, item, pay, session, subscription } = checkout();
    yield* TestClock.adjust("1 second");
    const billing = yield* scoped({ ...options, plans: [go], storage: { type: "memory" } });
    yield* billing.publishCatalog({ approve: () => true });
    yield* billing.upsertCustomer({ id: "org" });
    yield* billing.subscribe(input);
    pay();
    session.payment_status = "unpaid";
    expect(yield* billing.subscribe(input)).toEqual({ status: "pending", paymentUrl: null });
    session.payment_status = "no_payment_required";
    item.quantity = 2;
    expect((yield* Effect.flip(billing.subscribe(input))).code).toBe("OUTCOME_UNKNOWN");
    expect((yield* billing.getCustomer({ id: "org" }))?.subscriptions).toEqual([]);
    item.quantity = 1;
    for (const change of [
      { currency: "eur" },
      { collection_method: "send_invoice" },
      { customer: "cus_foreign" },
      { cancel_at: 1 },
      { metadata: { synza_subscription_id: "00000000-0000-4000-8000-000000000001" } },
    ]) {
      const original = { ...subscription };
      Object.assign(subscription, change);
      yield* Effect.flip(billing.subscribe(input));
      Object.assign(subscription, original);
      expect((yield* billing.getCustomer({ id: "org" }))?.subscriptions).toEqual([]);
    }
    item.price.id = "price_wrong";
    yield* Effect.flip(billing.subscribe(input));
    item.price.id = "price_go";
    expect(yield* billing.subscribe(input)).toEqual(accepted);
    expect((yield* billing.check(usage)).balance).toEqual({ remaining: 100n });
  }),
);

// @lat: [[webhookProcessing#Operator diagnostics]]
it("rejects contradictory references and distinguishes invalid terms from ownership", async () => {
  const { options, pay, event, subscription, session, item } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(input);
    pay();
    const invoice = {
      object: "invoice",
      id: "in_one",
      customer: "cus_org",
      billing_reason: "subscription_create",
      subscription: "sub_other",
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: subscription.id, metadata: subscription.metadata },
      },
    };
    for (const [type, object] of [
      ["invoice.paid", invoice],
      ["checkout.session.completed", { ...session, payment_status: "unpaid", invoice: "in_other" }],
    ] as const) {
      expect((await billing.handler(event(type, object))).status).toBe(503);
      expect(
        await jazz.db.all(app.synza_stripe_webhook_event.where({ eventType: type })),
      ).toMatchObject([{ status: "failed", lastFailureCode: "ATTRIBUTION" }]);
    }
    item.quantity = 2;
    expect((await billing.handler(event())).status).toBe(503);
    expect(
      await jazz.db.all(
        app.synza_stripe_webhook_event.where({ eventType: "checkout.session.completed" }),
      ),
    ).toMatchObject([{ status: "failed", attemptCount: 2, lastFailureCode: "INVALID_EVIDENCE" }]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeInvoiceId: null, stripeSubscriptionId: null },
    ]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[webhook#Failure results]]
it.effect.each(["customer_location", "provider"] as const)(
  "reports blocked collection once without leaking the provider error: %s",
  (reason) =>
    Effect.gen(function* () {
      const { options, pay, event, subscription, session } = checkout();
      const billing = yield* scoped({ ...options, storage: { type: "memory" } });
      yield* billing.publishCatalog({ approve: () => true });
      yield* billing.upsertCustomer({ id: "org" });
      yield* billing.subscribe(input);
      pay();
      session.payment_status = "unpaid";
      subscription.status = "incomplete";
      const invoice = {
        object: "invoice",
        id: "in_one",
        customer: "cus_org",
        billing_reason: "subscription_create",
        status: "draft",
        automatic_tax: {
          status: reason === "customer_location" ? "requires_location_inputs" : null,
        },
        last_finalization_error: {
          type: reason === "provider" ? "api_error" : "invalid_request_error",
          message: "private",
        },
        parent: {
          type: "subscription_details",
          subscription_details: { subscription: subscription.id, metadata: subscription.metadata },
        },
      };
      const logs: string[] = [];
      const logger = Logger.make(({ message }) => {
        logs.push(JSON.stringify(message));
      });
      for (let i = 0; i < 2; i++) {
        const response = yield* billing
          .handler(event("invoice.finalization_failed", invoice))
          .pipe(Effect.provide(Logger.layer([logger])));
        expect(response.status).toBe(204);
      }
      expect(
        logs.filter(
          (line) =>
            line.includes("finalization failed") &&
            line.includes("in_one") &&
            line.includes(reason),
        ),
      ).toHaveLength(1);
      expect(logs.join()).not.toContain("private");
      expect((yield* billing.check(usage)).balance).toEqual({ remaining: 10n });
    }),
);

// @lat: [[stripe#Remote execution and local acceptance]]
it.each([false, true])("closes only definitive Direct refusals (SDK retry: %s)", async (retry) => {
  const { options, state, calls } = checkout();
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    state.refuseDirect = true;
    state.retry = retry;
    state.hidden = true;
    await expect(billing.subscribe(direct)).rejects.toMatchObject({
      code: retry ? "OUTCOME_UNKNOWN" : "CONFLICT",
    });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    state.refuseDirect = false;
    if (retry)
      await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    else expect(await billing.subscribe(direct)).toEqual(accepted);
    expect(calls.filter((c) => c === "POST /v1/subscriptions")).toHaveLength(2);
  } finally {
    await billing.close();
  }
});

// @lat: [[stripe#Verification by operation]]
it.each(["command", "webhook"])(
  "recovers the verified Direct Subscription after a failed creation Invoice read via %s",
  async (via) => {
    const { options, state, calls, subscription, event } = checkout();
    const jazz = createJazz({ app, permissions, store: memory() });
    const billing = createSynza({
      ...options,
      storage: { type: "host", load: () => ({ jazz, app }) },
    });
    try {
      await billing.publishCatalog({ approve: () => true });
      await billing.upsertCustomer({ id: "org", upsertProviderCustomer: true });
      state.failInvoice = true;
      if (via === "webhook") {
        state.lost = true;
        await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
        expect(
          (await billing.handler(event("customer.subscription.created", subscription))).status,
        ).toBe(503);
      } else
        await expect(billing.subscribe(direct)).rejects.toMatchObject({
          code: "SERVICE_UNAVAILABLE",
        });
      const [mapping] = await jazz.db.all(app.synza_stripe_customer);
      expect.assert(mapping);
      expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
        {
          id: subscription.metadata.synza_subscription_id,
          stripeCustomerMappingId: mapping.id,
          stripeSubscriptionId: "sub_one",
          stripeInvoiceId: null,
          currentAssignmentId: null,
        },
      ]);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
      state.failInvoice = false;
      state.hidden = true;
      expect(await billing.subscribe(input)).toEqual(accepted);
      expect(calls.filter((c) => c.includes("subscriptions") || c.includes("checkout"))).toEqual([
        "POST /v1/subscriptions",
        ...(via === "webhook" ? ["GET /v1/subscriptions/sub_one"] : []),
        "GET /v1/subscriptions/sub_one",
      ]);
    } finally {
      await billing.close();
      await jazz.close();
    }
  },
);

// @lat: [[stripe#Verification by operation]]
it("retains verified Direct references when the continuation lookup fails", async () => {
  const { options, invoice, subscription, calls, event } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    invoice.status = "open";
    subscription.status = "incomplete";
    Object.assign(invoice, { payments: undefined });
    await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeSubscriptionId: "sub_one", stripeInvoiceId: "in_one", currentAssignmentId: null },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    const failed = event("invoice.payment_failed", invoice);
    const response = await billing.handler(failed.clone());
    expect(response.status).toBe(204);
    expect(calls.filter((c) => c.includes("invoice_payments"))).toHaveLength(1);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    invoice.status = "paid";
    subscription.status = "active";
    expect(await billing.subscribe(input)).toEqual(accepted);
    expect((await billing.handler(failed)).status).toBe(204);
    expect(await jazz.db.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "processed" },
    ]);
    expect(
      calls.filter((c) => c.includes("/subscriptions") && c !== "GET /v1/subscriptions/sub_one"),
    ).toEqual(["POST /v1/subscriptions"]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("recovers a lost Direct response without rerouting or accepting conflicting payment evidence", async () => {
  const { options, state, calls, invoice } = checkout();
  state.lost = true;
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    state.method = "";
    state.hidden = true;
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(Object.fromEntries(state.lookup)).toMatchObject({ status: "all", customer: "cus_org" });
    state.hidden = false;
    state.ambiguous = true;
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    state.ambiguous = false;
    invoice.customer = "cus_wrong";
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    invoice.customer = "cus_org";
    expect(await billing.subscribe(input)).toEqual(accepted);
    expect(calls.filter((c) => c === "POST /v1/subscriptions" || c.includes("checkout"))).toEqual([
      "POST /v1/subscriptions",
    ]);
  } finally {
    await billing.close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.each(["retry", "unknown parameter"])("keeps a refusal unresolved after %s", async (scenario) => {
  const { options, state, calls } = checkout();
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    state.reject = true;
    state.retry = scenario === "retry";
    if (!state.retry) state.param = "unrelated";
    state.hidden = true;
    for (let i = 0; i < 2; i++)
      await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(calls.filter((c) => c === "POST /v1/checkout/sessions")).toHaveLength(
      scenario === "retry" ? 2 : 1,
    );
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
  } finally {
    await billing.close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("reconciles a lost response across SQLite restart without current publication", async () => {
  const path = await mkdtemp(join(tmpdir(), "synza-"));
  const { options, state, pay, calls } = checkout();
  const storage = { type: "sqlite", path } as const;
  async function snapshot() {
    const jazz = createJazz({ app, permissions, store: sqlite({ path, blobs: "sqlite" }) });
    try {
      const bindings = await jazz.db.all(app.synza_stripe_subscription);
      const selections = await jazz.db.all(
        app.synza_subscription.where({ billingInterval: "month" }),
      );
      return { bindings, selections };
    } finally {
      await jazz.close();
    }
  }
  const first = createSynza({ ...options, storage });
  try {
    await first.publishCatalog({ approve: () => true });
    await first.upsertCustomer({ id: "org", upsertProviderCustomer: true });
    state.lost = true;
    await expect(first.subscribe(input)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    await first.close();
    const {
      bindings: [binding],
      selections: [selection],
    } = await snapshot();
    expect(binding.id).toBe(selection.id);
    const second = createSynza({ ...options, plans: [], storage });
    try {
      state.hidden = true;
      await expect(second.subscribe(input)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      state.hidden = false;
      state.ambiguous = true;
      await expect(second.subscribe(input)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      state.ambiguous = false;
      pay();
      expect(await second.subscribe(input)).toEqual(accepted);
      expect(calls.filter((c) => c === "POST /v1/checkout/sessions")).toHaveLength(1);
      expect((await second.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
        { planId: "go" },
      ]);
    } finally {
      await second.close();
    }
    expect(await snapshot()).toMatchObject({
      bindings: [
        {
          id: binding.id,
          stripeCustomerMappingId: binding.stripeCustomerMappingId,
          currentAssignmentId: selection.id,
          stripeCheckoutSessionId: "cs_one",
          stripeSubscriptionId: "sub_one",
          stripeInvoiceId: "in_one",
        },
      ],
      selections: [
        {
          id: selection.id,
          customerId: selection.customerId,
          planVersionId: selection.planVersionId,
          phase: "accepted",
        },
      ],
    });
  } finally {
    await first.close();
    await rm(path, { recursive: true, force: true });
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("preserves rejected and expired origins, never reopens them and permits a new Start", async () => {
  const jazz = createJazz({ app, permissions, store: memory() });
  const { options, state, calls, session, event, pay, subscription } = checkout();
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org", upsertProviderCustomer: true });
    for (const request of [
      { ...input, intervalCount: 1 },
      { ...input, cancelUrl: undefined },
    ]) {
      await expect(billing.subscribe(request)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    state.reject = true;
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "CONFLICT" });
    state.reject = false;
    await billing.subscribe(input);
    const expired = session.client_reference_id;
    await expect(
      billing.subscribe({
        ...input,
        planId: "free",
        intervalCount: undefined,
        forceCheckout: false,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    session.success_url = "https://denied.test/";
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    session.status = "expired";
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await jazz.db.all(app.synza_subscription.where({ phase: "closed" }))).toHaveLength(2);
    expect(await jazz.db.all(app.synza_stripe_subscription.where({ id: expired }))).toMatchObject([
      { stripeCheckoutSessionId: "cs_one" },
    ]);
    pay();
    const delayed = event();
    const originalMetadata = { ...subscription.metadata };
    Object.assign(session, {
      id: "cs_two",
      status: "open",
      payment_status: "unpaid",
      subscription: null,
      invoice: null,
      success_url: input.successUrl,
    });
    expect((await billing.subscribe(input)).status).toBe("interaction_required");
    subscription.metadata = originalMetadata;
    const before = await jazz.db.all(app.synza_stripe_subscription.orderBy("id"));
    expect((await billing.handler(delayed)).status).toBe(503);
    expect(await jazz.db.all(app.synza_stripe_subscription.orderBy("id"))).toEqual(before);
    expect(await jazz.db.all(app.synza_subscription.where({ id: expired }))).toMatchObject([
      { phase: "closed" },
    ]);
    expect(
      await jazz.db.all(app.synza_subscription.where({ id: session.client_reference_id })),
    ).toMatchObject([{ phase: "pending" }]);
    expect(await jazz.db.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", lastFailureCode: "ATTRIBUTION" },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect(await jazz.db.all(app.synza_activity_log)).toHaveLength(2);
    expect(calls.filter((c) => c === "POST /v1/checkout/sessions")).toHaveLength(3);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("uses a retained Subscription link for an initial Invoice without metadata", async () => {
  const { options, session, pay, event, subscription } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(input);
    pay();
    session.payment_status = "unpaid";
    session.invoice = null;
    expect((await billing.subscribe(input)).status).toBe("pending");
    pay();
    const invoice = {
      object: "invoice",
      id: "in_one",
      customer: "cus_org",
      billing_reason: "subscription_create",
      parent: {
        type: "subscription_details",
        subscription_details: { subscription: subscription.id },
      },
    };
    expect((await billing.handler(event("invoice.paid", invoice))).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    const [mapping] = await jazz.db.all(
      app.synza_stripe_customer.where({ stripeCustomerId: invoice.customer }),
    );
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      {
        id: session.client_reference_id,
        currentAssignmentId: session.client_reference_id,
        stripeInvoiceId: invoice.id,
        stripeCustomerMappingId: mapping.id,
      },
    ]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
it("does not activate from an older active response after a newer restrictive verification", async () => {
  const { options, pay, event, subscription, state } = checkout();
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(input);
    pay();
    subscription.status = "past_due";
    expect(await billing.subscribe(input)).toEqual({ status: "pending", paymentUrl: null });
    expect(await billing.subscribe(input)).toEqual({ status: "pending", paymentUrl: null });
    subscription.status = "active";
    state.beforeSubscription = async () => {
      state.beforeSubscription = async () => {};
      subscription.status = "past_due";
      expect(
        (await billing.handler(event("customer.subscription.updated", subscription))).status,
      ).toBe(204);
    };
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    subscription.status = "active";
    expect(await billing.subscribe(input)).toEqual(accepted);
  } finally {
    await billing.close();
  }
});

// @lat: [[webhookProcessing#Acceptance scenarios]]
it("preserves usage when another Jazz client accepts Checkout before creation returns", async () => {
  const server = await startLocalJazzServer({ schema: app, permissions, inMemory: true });
  const { options, state, calls, event, pay } = checkout();
  const storage = {
    type: "remote",
    url: server.url,
    appId: server.appId,
    secret: server.adminSecret,
  } as const;
  const notices: string[] = [];
  const on = {
    "customer.updated": () => {
      notices.push("changed");
    },
  };
  const left = createSynza({ ...options, storage, on });
  const right = createSynza({ ...options, storage, on });
  try {
    await left.publishCatalog({ approve: () => true });
    await left.upsertCustomer({ id: "org", upsertProviderCustomer: true });
    await right.ready();
    notices.length = 0;
    state.beforeReturn = async () => {
      expect((await right.subscribe(input)).status).toBe("interaction_required");
      pay();
      expect((await right.handler(event())).status).toBe(204);
      await right.report(usage);
    };
    expect(await left.subscribe(input)).toEqual(accepted);
    expect(notices).toEqual(["changed"]);
    expect(calls.filter((c) => c === "POST /v1/checkout/sessions")).toHaveLength(1);
    expect((await left.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await left.close();
    await right.close();
    await server.stop();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("recovers a lost activation verdict without a second grant or charge", async () => {
  const jazz = createJazz({ app, permissions, store: memory() });
  const { options, calls, pay, session } = checkout();
  let rejectActivity = false;
  let lose = false;
  const provider = options.provider;
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
    provider: {
      ...provider,
      connect(...[db, ...args]: Parameters<typeof provider.connect>) {
        const lost: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db
              .serializableTransaction((tx) =>
                body({
                  ...tx,
                  insert: (table, data, options) =>
                    rejectActivity && table._table === app.synza_activity_log._table
                      ? Effect.fail(new JazzError({ operation: "insert", cause: "rejected" }))
                      : tx.insert(table, data, options),
                }),
              )
              .pipe(
                Effect.flatMap((result) => {
                  if (!lose) return Effect.succeed(result);
                  lose = false;
                  return Effect.fail(
                    new JazzError({ operation: "serializableTransaction", cause: "lost" }),
                  );
                }),
              ),
        };
        return provider.connect(lost, ...args);
      },
    },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(input);
    await billing.report(usage);
    pay();
    session.payment_status = "unpaid";
    expect(await billing.subscribe(input)).toEqual({ status: "pending", paymentUrl: null });
    pay();
    rejectActivity = true;
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
    expect(
      await jazz.db.all(app.synza_subscription.where({ id: session.client_reference_id })),
    ).toMatchObject([{ phase: "pending" }]);
    expect(
      await jazz.db.all(
        app.synza_entitlement.where({ subscriptionId: session.client_reference_id }),
      ),
    ).toEqual([]);
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      {
        currentAssignmentId: null,
        stripeInvoiceId: "in_one",
        stripeSubscriptionId: "sub_one",
        stripeCheckoutSessionId: "cs_one",
      },
    ]);
    rejectActivity = false;
    lose = true;
    await expect(billing.subscribe(input)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    await billing.report(usage);
    expect(await billing.subscribe(input)).toEqual(accepted);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(calls.filter((c) => c === "POST /v1/checkout/sessions")).toHaveLength(1);
    expect(
      await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.replaced" })),
    ).toHaveLength(1);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[invoice#Acceptance scenarios]]
// @lat: [[webhookProcessing#Acceptance scenarios]]
// @lat: [[webhook#When handlers run]]
const invoiceCheckout = Effect.gen(function* () {
  const { options, pay, event, subscription, invoice: creation } = checkout();
  const failure: { at?: "insert" | "commit" } = {};
  const jazz = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (host) => Effect.promise(() => host.close()),
  );
  const db = Jazz.fromDb(jazz.db);
  const notices: string[] = [];
  const billing = yield* scoped({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
    provider: {
      ...options.provider,
      connect(...[db, ...args]: Parameters<typeof options.provider.connect>) {
        return options.provider.connect(
          {
            ...db,
            serializableTransaction: (body) => {
              let invoiceWrite = false;
              return db.serializableTransaction((tx) =>
                Effect.filterOrFail(
                  body({
                    ...tx,
                    insert: (table, data, opts) => {
                      if (table._table === app.synza_stripe_invoice._table) {
                        invoiceWrite = true;
                        if (failure.at === "insert")
                          return Effect.fail(
                            new JazzError({ operation: "insert", cause: "Invoice write" }),
                          );
                      }
                      return tx.insert(table, data, opts);
                    },
                  }),
                  () => failure.at !== "commit" || !invoiceWrite,
                  () =>
                    new JazzError({ operation: "insert", cause: "Invoice transaction refused" }),
                ),
              );
            },
          },
          ...args,
        );
      },
    },
    on: {
      "customer.updated": ({ payload }) => {
        if (payload.subscriptions[0].billingStatus === "active") {
          notices.push("paid");
          throw Error("host");
        }
      },
      "invoice.updated": () => {
        notices.push("invoice");
        throw Error("invoice handler failed");
      },
    },
  });
  yield* billing.publishCatalog({ approve: () => true });
  yield* billing.upsertCustomer({ id: "org" });
  yield* billing.subscribe(input);

  pay();
  const invoice = { ...creation, total: 1000, amount_paid: 1000 };
  const created = () => billing.handler(event("customer.subscription.created", subscription));
  const deliver = () => billing.handler(event("invoice.paid", invoice));
  const receipt = db.all(app.synza_stripe_webhook_event.where({ eventType: "invoice.paid" }));
  const activate = Effect.gen(function* () {
    expect((yield* created()).status).toBe(204);
    notices.length = 0;
    expect(subscription.metadata.synza_subscription_id).toBeTruthy();
    expect((yield* billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "go", billingStatus: "active" },
    ]);
    yield* billing.report({ ...usage, amount: 10 });
  });
  const verifyReplay = Effect.fnUntraced(function* (remaining: bigint, expectedNotices: string[]) {
    expect((yield* deliver()).status).toBe(204);
    expect(notices.sort()).toEqual(expectedNotices);
    yield* billing.report(usage);
    expect((yield* created()).status).toBe(204);
    expect((yield* deliver()).status).toBe(204);
    expect(notices.sort()).toEqual(expectedNotices);
    expect((yield* billing.listInvoices({ customerId: "org" })).total).toBe(1);
    expect(yield* receipt).toMatchObject([{ status: "processed", attemptCount: 2 }]);
    expect((yield* billing.check(usage)).balance).toEqual({ remaining });
  });
  return {
    billing,
    db,
    event,
    subscription,
    notices,
    failure,
    invoice,
    activate,
    deliver,
    receipt,
    verifyReplay,
  };
});

// @lat: [[webhook#Handler execution]]
// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.effect.each(["insert", "commit"] as const)("rolls back activation on Invoice %s failure", (at) =>
  Effect.gen(function* () {
    const { billing, failure, db, deliver, notices, receipt, verifyReplay } =
      yield* invoiceCheckout;
    failure.at = at;
    expect((yield* deliver()).status).toBe(503);
    expect(notices).toEqual([]);
    expect((yield* billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect(yield* db.all(app.synza_stripe_invoice)).toEqual([]);
    expect(yield* receipt).toMatchObject([{ status: "failed", attemptCount: 1 }]);
    delete failure.at;
    yield* verifyReplay(99n, ["invoice", "paid"]);
  }),
);

// @lat: [[invoice#Acceptance scenarios]]
it.effect("preserves prior activation and spending when the Invoice write fails", () =>
  Effect.gen(function* () {
    const start = yield* invoiceCheckout;
    yield* start.activate;
    start.failure.at = "insert";
    expect((yield* start.deliver()).status).toBe(503);
    expect(start.notices).toEqual([]);
    expect((yield* start.billing.check(usage)).balance).toEqual({ remaining: 90n });
    const id = start.subscription.metadata.synza_subscription_id;
    expect(yield* start.db.all(app.synza_subscription.where({ id }))).toMatchObject([
      { phase: "accepted" },
    ]);
    expect(yield* start.receipt).toMatchObject([{ status: "failed", attemptCount: 1 }]);
    delete start.failure.at;
    yield* start.verifyReplay(89n, ["invoice"]);
  }),
);

// @lat: [[invoice#Synchronize invoice observations]]
it.effect("denies activation when another Customer owns the creation Invoice", () =>
  Effect.gen(function* () {
    const { billing, db, invoice, event, deliver, notices, receipt } = yield* invoiceCheckout;
    yield* billing.upsertCustomer({ id: "other" });
    const [other] = yield* db.all(app.synza_customer.where({ customerId: "other" }));
    yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_stripe_customer, { customerId: other.id, stripeCustomerId: "cus_other" }),
    );
    const foreign = { ...invoice, customer: "cus_other", status: "open" };
    expect((yield* billing.handler(event("invoice.finalized", foreign))).status).toBe(204);
    notices.length = 0;
    expect((yield* deliver()).status).toBe(409);
    expect(yield* receipt).toMatchObject([{ status: "failed", lastFailureCode: "ATTRIBUTION" }]);
    expect(yield* db.all(app.synza_stripe_invoice)).toMatchObject([
      { customerId: other.id, status: "open" },
    ]);
    expect((yield* billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect(notices).toEqual([]);
  }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.effect.each(["restoration", "termination"])(
  "rolls back %s with the renewal Invoice and accepts replay once",
  (scenario) =>
    Effect.gen(function* () {
      const { billing, db, event, subscription, notices, failure, invoice, activate, receipt } =
        yield* invoiceCheckout;
      yield* activate;
      subscription.status = "unpaid";
      expect(
        (yield* billing.handler(event("customer.subscription.updated", subscription))).status,
      ).toBe(204);
      const before = yield* db.all(app.synza_entitlement);
      const activity = yield* db.all(app.synza_activity_log);
      subscription.status = scenario === "termination" ? "canceled" : "active";
      const renewal = { ...invoice, id: "in_cycle", billing_reason: "subscription_cycle" };
      const deliver = () => billing.handler(event("invoice.paid", renewal));
      failure.at = "insert";
      expect((yield* deliver()).status).toBe(503);
      expect((yield* billing.check(usage)).allowed).toBe(false);
      expect((yield* billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
        { planId: "go", billingStatus: "unpaid" },
      ]);
      expect(yield* db.all(app.synza_entitlement)).toEqual(before);
      expect(yield* db.all(app.synza_activity_log)).toEqual(activity);
      expect(yield* db.all(app.synza_stripe_invoice)).toEqual([]);
      expect(notices).toEqual([]);
      delete failure.at;
      expect((yield* deliver()).status).toBe(204);
      expect((yield* deliver()).status).toBe(204);
      const [owner] = yield* db.all(app.synza_customer.where({ customerId: "org" }));
      expect(yield* db.all(app.synza_stripe_invoice)).toMatchObject([
        {
          customerId: owner.id,
          stripeInvoiceId: renewal.id,
          status: "paid",
          currency: "usd",
          amountPaid: 1000n,
          amountRemaining: 0n,
        },
      ]);
      expect(yield* receipt).toMatchObject([
        { status: "processed", stripeResourceId: renewal.id, attemptCount: 2 },
      ]);
      if (scenario === "termination") {
        expect((yield* billing.check(usage)).balance).toEqual({ remaining: 10n });
        expect(
          yield* db.all(app.synza_activity_log.where({ kind: "subscription.ended" })),
        ).toHaveLength(1);
        expect(notices).toEqual(["invoice"]);
        return;
      }
      expect((yield* billing.check(usage)).balance).toEqual({ remaining: 90n });
      expect(notices.sort()).toEqual(["invoice", "paid"]);
      expect(
        yield* db.all(app.synza_activity_log.where({ kind: "subscription.eligibility_changed" })),
      ).toHaveLength(2);
    }),
);
