import { assert, it, expect, expectTypeOf } from "@effect/vitest";
import { Effect, Unify } from "effect";
import { createJazz, memory } from "jazz-tools/backend";

import { stripe } from "@synza/stripe";
import { apiVersion } from "@synza/stripe";
import { createSynza, SynzaError } from "synza";
import type { SubscriptionSummary } from "synza";
import { feature, plan } from "synza/catalog";
import { createSynza as createEffect } from "synza/effect";
import type { SubscriptionSummary as EffectSummary } from "synza/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { stripeClient } from "../customer/client.ts";
import { customerWithDefault } from "../payment-method/card.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const free = plan({
  id: "free",
  group: "main",
  default: true,
  includes: [credits({ limit: 10, reset: "day" })],
});
const customerId = "org";
const usage = { customerId, featureId: "credits" };
const webhookClient = stripeClient(() => {
  throw new Error("Unexpected remote work");
});
const options = {
  plans: [free],
  provider: stripe({
    client: webhookClient,
    account: "acct_test",
    livemode: false,
    webhookSecret: "whsec_test",
  }),
} as const;

// @lat: [[billingApi#Execution surfaces]]
// @lat: [[billingApi#Customer resolution]]
it.effect("matches server API keys and rejects unknown fields before HTTP identification", () =>
  Effect.gen(function* () {
    let identified = false;
    const config = {
      ...options,
      storage: { type: "memory" },
      identify: () => {
        identified = true;
        return { id: customerId };
      },
    } as const;
    const scoped = yield* createEffect(config);
    const billing = yield* Effect.acquireRelease(
      Effect.sync(() => createSynza(config)),
      (instance) => Effect.promise(() => instance.close()),
    );
    expectTypeOf<keyof typeof billing>().toEqualTypeOf<keyof typeof scoped>();
    const invalid = { planId: free.id, customerId, timing: "immediate" };
    for (const action of ["subscribe", "cancel", "resume", "purchase"] as const) {
      const error = yield* Effect.flip(Unify.unify(scoped[action](invalid)));
      expect(error.code).toBe("INVALID_INPUT");
      yield* Effect.promise(() =>
        expect(billing[action](invalid)).rejects.toMatchObject({ code: "INVALID_INPUT" }),
      );
      const response = yield* scoped.handler(
        new Request(`https://shop.test/synza/api/${action}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(invalid),
        }),
      );
      expect(response.status).toBe(400);
    }
    expect(identified).toBe(false);
  }),
);

// @lat: [[catalog#Choose default Plans]]
it("assigns only enabled defaults and allows explicit selection of the others", async () => {
  const billing = createSynza({
    ...options,
    plans: [
      free,
      plan({ id: "manual", group: "side", default: false }),
      plan({ id: "optional", group: "extra" }),
    ],
    storage: { type: "memory" },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: customerId });
    const assignments = async () =>
      (await billing.getCustomer({ id: customerId }))?.subscriptions
        .map((row) => row.planId)
        .sort();
    expect(await assignments()).toEqual(["free"]);
    for (const planId of ["manual", "optional"] as const)
      expect(await billing.subscribe({ customerId, planId })).toEqual({
        status: "accepted",
        paymentUrl: null,
      });
    expect(await assignments()).toEqual(["free", "manual", "optional"]);
  } finally {
    await billing.close();
  }
});

// @lat: [[customer#Identify HTTP requests]]
it("keeps the authorized profile without backfilling defaults after publication", async () => {
  const billing = createSynza({
    ...options,
    plans: [free],
    storage: { type: "memory" },
    identify: () => ({ id: customerId, name: "First" }),
  });
  try {
    const response = await billing.handler(
      new Request("https://shop.test/synza/api/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId: free.id }),
      }),
    );
    expect(response.status).toBe(404);
    expect(await billing.getCustomer({ id: customerId })).toMatchObject({
      name: "First",
      subscriptions: [],
      entitlements: [],
    });
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: customerId });
    expect(await billing.getCustomer({ id: customerId })).toMatchObject({
      name: "First",
      subscriptions: [],
      entitlements: [],
    });
  } finally {
    await billing.close();
  }
});

// @lat: [[customer#Free defaults]]
// @lat: [[authorization#Host boundary]]
it("authorizes setup before profile writes and assigns the selected default only once", async () => {
  const other = plan({
    id: "other",
    group: "main",
    default: true,
    includes: [credits({ limit: 2, reset: "week" })],
  });
  const extra = plan({ id: "extra", group: "side", default: true });
  const jazz = createJazz({ app, permissions, store: memory() });
  let name = "First";
  const changes: string[][] = [];
  const billing = createSynza({
    ...options,
    plans: [other, extra],
    storage: { type: "host", load: () => ({ jazz, app }) },
    identify: ({ action, input }) => {
      if (action !== "subscribe" || input.planId === "denied") throw new SynzaError("FORBIDDEN");
      Object.assign(input, { planId: "free" });
      return { id: customerId, name };
    },
    on: {
      "customer.updated": ({ payload }) => {
        changes.push(payload.subscriptions.map((row) => row.planId).sort());
      },
    },
  });
  const send = (body: object) =>
    billing.handler(
      new Request("https://shop.test/synza/api/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const target = { planId: other.id };
  try {
    await billing.publishCatalog({ approve: () => true });
    for (const body of [
      { planId: "denied" },
      { ...target, customerId: "other" },
      { ...target, successUrl: "https://denied.test" },
    ])
      assert.strictEqual((await send(body)).status, 403);
    assert.isNull(await billing.getCustomer({ id: customerId }));
    const response = await send(target);
    assert.strictEqual(response.status, 200);
    assert.deepStrictEqual(await response.json(), { status: "accepted", paymentUrl: null });
    assert.lengthOf(await jazz.db.all(app.synza_subscription), 2);
    await billing.report(usage);
    name = "Changed";
    assert.strictEqual((await send({ ...target, timing: "periodEnd" })).status, 400);
    assert.strictEqual((await billing.getCustomer({ id: customerId }))?.name, "First");
    for (const invalid of [{ interval: "month" }, { intervalCount: 1 }, { forceCheckout: true }])
      assert.strictEqual((await send({ ...target, ...invalid })).status, 400);
    assert.strictEqual((await billing.getCustomer({ id: customerId }))?.name, name);
    assert.strictEqual((await send(target)).status, 200);
    assert.strictEqual((await billing.getCustomer({ id: customerId }))?.name, name);
    assert.deepStrictEqual((await billing.check(usage)).balance, { remaining: 1n });
    assert.deepStrictEqual(changes, [["extra", "other"]]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[webhook#Duplicates, ordering, and retries]]
it.each([
  {
    type: "customer.updated",
    object: { id: "cus_test", object: "customer", invoice_settings: "private" },
  },
  {
    type: "payment_method.updated",
    object: { id: "pm_test", object: "payment_method", customer: "cus_test", type: "private!" },
  },
])("rejects malformed $type with a safe diagnosis", async ({ type, object }) => {
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    const body = JSON.stringify({
      id: "evt_invalid",
      object: "event",
      type,
      livemode: false,
      api_version: apiVersion,
      created: 100,
      data: { object },
    });
    const signature = webhookClient.webhooks.generateTestHeaderString({
      payload: body,
      secret: "whsec_test",
    });
    const response = await billing.handler(
      new Request("https://shop.test/synza/webhook", {
        method: "POST",
        headers: { "stripe-signature": signature },
        body,
      }),
    );
    assert.strictEqual(response.status, 400);
    const error = await response.json();
    assert.strictEqual(error.code, "INVALID_INPUT");
    const receipts = await jazz.db.all(app.synza_stripe_webhook_event);
    assert.lengthOf(receipts, 1);
    assert.deepInclude(receipts[0], {
      stripeEventId: "evt_invalid",
      status: "failed",
      lastFailureCode: "INVALID_EVIDENCE",
      processedAt: null,
    });
    assert.notInclude(JSON.stringify({ error, receipts }), "private");
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[publishCatalog#Publish offers]]
it.effect("reports a Feature conflict introduced during approval as CONFLICT", () =>
  Effect.gen(function* () {
    const jazz = yield* Effect.acquireRelease(
      Effect.sync(() => createJazz({ app, permissions, store: memory() })),
      (store) => Effect.promise(() => store.close()),
    );
    const storage = { type: "host", load: () => ({ jazz, app }) } as const;
    const billing = yield* createEffect({ ...options, storage });
    const other = createSynza({
      ...options,
      storage,
      plans: [plan({ id: "other", includes: [feature({ id: "credits", kind: "boolean" })()] })],
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => other.close()));
    const failure = yield* Effect.flip(
      billing.publishCatalog({
        approve: async () => {
          await other.publishCatalog({ approve: () => true });
          return true;
        },
      }),
    );
    assert.instanceOf(failure, SynzaError);
    assert.strictEqual(failure.code, "CONFLICT");
  }),
);

// @lat: [[billingApi#Execution surfaces]]
it("preserves spent units across profile updates through the Promise API", async () => {
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    assert.strictEqual((await billing.publishCatalog({ approve: () => true })).status, "complete");
    const created = await billing.upsertCustomer({ id: customerId, metadata: { tier: "a" } });
    assert.deepStrictEqual(created, { id: customerId, metadata: { tier: "a" } });
    // @lat: [[entitlement#Check Feature access]]
    const unknown = { customerId, featureId: "unknown" };
    await expect(billing.check(unknown)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(billing.report(unknown)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await billing.report({ ...usage, amount: 3 });
    const assignments = await jazz.db.all(app.synza_subscription);
    const grants = await jazz.db.all(app.synza_entitlement);
    const updated = await billing.upsertCustomer({ id: customerId, name: "Updated" });
    assert.deepStrictEqual(updated, { ...created, name: "Updated" });
    assert.deepStrictEqual(await jazz.db.all(app.synza_subscription), assignments);
    assert.deepStrictEqual(await jazz.db.all(app.synza_entitlement), grants);
    assert.deepStrictEqual((await billing.check(usage)).balance, { remaining: 7n });
    assert.strictEqual((await billing.listCustomers()).data[0].name, "Updated");
    await billing.deleteCustomer({ id: customerId });
    assert.isNull(await billing.getCustomer({ id: customerId }));
    await expect(billing.check(usage)).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[billingApi#Execution surfaces]]
it.effect("runs scoped Effect operations with the same safe failures", () =>
  Effect.gen(function* () {
    const jazz = yield* Effect.acquireRelease(
      Effect.sync(() => createJazz({ app, permissions, store: memory() })),
      (store) => Effect.promise(() => store.close()),
    );
    const billing = yield* createEffect({
      ...options,
      storage: { type: "host", load: () => ({ jazz, app }) },
    });
    const failure = yield* Effect.flip(billing.check(usage));
    assert.instanceOf(failure, SynzaError);
    assert.strictEqual(failure.code, "NOT_FOUND");
    yield* billing.publishCatalog({ approve: () => true });
    const saved = yield* billing.upsertCustomer({ id: customerId });
    assert.deepStrictEqual(saved, { id: customerId });
    // @lat: [[entitlement#Check Feature access]]
    const unknown = { customerId, featureId: "unknown" };
    assert.strictEqual((yield* Effect.flip(billing.check(unknown))).code, "INVALID_INPUT");
    assert.strictEqual((yield* Effect.flip(billing.report(unknown))).code, "INVALID_INPUT");
    assert.deepStrictEqual((yield* billing.check(usage)).balance, { remaining: 10n });
    yield* billing.report({ ...usage, amount: 4 });
    assert.deepStrictEqual((yield* billing.check(usage)).balance, { remaining: 6n });
    yield* billing.deleteCustomer({ id: customerId });
    assert.isNull(yield* billing.getCustomer({ id: customerId }));
  }),
);

// @lat: [[customer#Free defaults]]
it("activates published defaults once per lifetime and isolates setup handlers", async () => {
  const calls: unknown[] = [];
  const billing = createSynza({
    ...options,
    plans: [
      plan({
        id: free.id,
        group: "main",
        default: true,
        includes: [...free.includes, feature({ id: "access", kind: "boolean" })()],
      }),
      plan({ id: "empty", group: "other", default: true }),
    ],
    storage: { type: "memory" },
    on: {
      "customer.updated": ({ payload }) => {
        expectTypeOf(payload.subscriptions).toEqualTypeOf<readonly SubscriptionSummary[]>();
        calls.push(payload.customerId);
        throw new Error("host failure");
      },
      "*": ({ event }) => {
        if (event.name === "customer.updated") {
          expectTypeOf(event.payload.subscriptions).toEqualTypeOf<readonly EffectSummary[]>();
          calls.push(event.payload.subscriptions.map((row) => row.planId).sort());
        }
      },
    },
  });
  try {
    await billing.upsertCustomer({ id: "early" });
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "early", name: "Updated" });
    assert.deepStrictEqual((await billing.getCustomer({ id: "early" }))?.subscriptions, []);
    assert.isEmpty(calls);
    const profile = { id: customerId };
    await billing.upsertCustomer(profile);
    await billing.upsertCustomer(profile);
    const customer = await billing.getCustomer(profile);
    assert.deepStrictEqual(await billing.check({ customerId, featureId: "access" }), {
      allowed: true,
      balance: null,
    });
    assert.deepStrictEqual(customer?.subscriptions.map((row) => row.planId).sort(), [
      "empty",
      "free",
    ]);
    assert.deepStrictEqual(calls, [customerId, ["empty", "free"]]);
    await billing.report(usage);
    await billing.deleteCustomer(profile);
    await billing.upsertCustomer(profile);
    assert.deepStrictEqual((await billing.check(usage)).balance, { remaining: 10n });
    assert.lengthOf(calls, 4);
  } finally {
    await billing.close();
  }
});

// @lat: [[purchase#Handle uncertain payment]]
it.each(["pending", "unconfirmed"])(
  "accepts a signed %s payment without redispatch or refill",
  async (response) => {
    const pack = plan({
      id: "pack",
      prices: [{ amount: 2 }],
      includes: [credits({ limit: 1000 })],
    });
    const intent = {
      id: "pi_1",
      object: "payment_intent",
      customer: "cus_1",
      currency: "usd",
      amount: 200,
      amount_received: 0,
      status: "processing",
      metadata: { synza_purchase_id: "" },
    };
    let creates = 0;
    let searches = 0;
    let more = false;
    let matches: (typeof intent)[] = [];
    const client = stripeClient((method, path, body) => {
      switch (`${method} ${path}`) {
        case "POST /v1/products":
          return Response.json({ id: "prod_1" });
        case "POST /v1/prices":
          return Response.json({ id: "price_1" });
        case "POST /v1/customers":
          return Response.json({
            id: "cus_1",
            object: "customer",
            metadata: { synza_customer_id: body.get("metadata[synza_customer_id]") },
          });
        case "GET /v1/customers/cus_1":
          return customerWithDefault("cus_1", "pm_card");
        case "POST /v1/payment_intents":
          creates++;
          intent.metadata.synza_purchase_id = body.get("metadata[synza_purchase_id]") ?? "";
          if (response === "unconfirmed") return Response.json({});
          return Response.json(intent);
        case "GET /v1/payment_intents":
          searches++;
          return Response.json({ object: "list", data: matches, has_more: more });
        case "GET /v1/payment_intents/pi_1":
          return Response.json(intent);
        default:
          throw new Error(path);
      }
    });
    const jazz = createJazz({ app, permissions, store: memory() });
    const billing = createSynza({
      storage: { type: "host", load: () => ({ jazz, app }) },
      plans: [pack],
      provider: stripe({
        client,
        webhookSecret: "whsec_test",
        account: "acct_test",
        livemode: false,
      }),
    });
    try {
      await billing.publishCatalog({ approve: () => true });
      await billing.upsertCustomer({ id: customerId });
      await expect(billing.listPaymentMethods({ customerId })).resolves.toMatchObject({
        data: [],
        total: 0,
      });
      const intentKey = { customerId, planId: "pack", requestId: "pack-order" } as const;
      const started = billing.purchase(intentKey);
      if (response === "unconfirmed")
        await expect(started).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      else await expect(started).resolves.toMatchObject({ status: "pending" });
      const purchaseId = intent.metadata.synza_purchase_id;
      assert.isNotEmpty(purchaseId);
      if (response === "unconfirmed") {
        await expect(billing.purchase(intentKey)).rejects.toMatchObject({
          code: "OUTCOME_UNKNOWN",
        });
        // @lat: [[stripe#Operation identity and correlation]]
        const paid = { ...intent, status: "succeeded", amount_received: 200 };
        matches = [paid, { ...paid, id: "pi_2" }];
        await expect(billing.purchase({ customerId, purchaseId })).rejects.toMatchObject({
          code: "OUTCOME_UNKNOWN",
        });
        matches = [paid];
        more = true;
        const before = searches;
        await expect(billing.purchase({ customerId, purchaseId })).rejects.toMatchObject({
          code: "OUTCOME_UNKNOWN",
        });
        assert.isAtMost(searches - before, 1);
      } else assert.strictEqual((await started).purchaseId, purchaseId);
      assert.isFalse((await billing.check(usage)).allowed);
      Object.assign(intent, { status: "succeeded", amount_received: 200 });
      matches = [intent];
      const deliver = async (id: string) => {
        const body = JSON.stringify({
          id,
          object: "event",
          type: "payment_intent.succeeded",
          livemode: false,
          api_version: apiVersion,
          created: 100,
          data: { object: intent },
        });
        const signature = client.webhooks.generateTestHeaderString({
          payload: body,
          secret: "whsec_test",
        });
        const response = await billing.handler(
          new Request("https://shop.test/synza/webhook", {
            method: "POST",
            headers: { "stripe-signature": signature },
            body,
          }),
        );
        assert.isTrue(response.ok);
      };
      await deliver("evt_1");
      await billing.report({ ...usage, amount: 30 });
      await deliver("evt_1");
      await deliver("evt_2");
      await expect(billing.purchase(intentKey)).resolves.toMatchObject({
        purchaseId,
        status: "accepted",
      });
      await expect(billing.purchase({ ...intentKey, interaction: "hosted" })).rejects.toMatchObject(
        { code: "CONFLICT" },
      );
      assert.strictEqual((await billing.purchase({ customerId, purchaseId })).status, "accepted");
      const detail = await billing.getPurchase({ customerId, purchaseId });
      assert.instanceOf(detail?.acceptedAt, Date);
      assert.strictEqual(detail?.requestId, intentKey.requestId);
      assert.strictEqual((await billing.listPurchases({ customerId })).total, 1);
      assert.deepStrictEqual((await billing.check(usage)).balance, { remaining: 970n });
      assert.strictEqual(creates, 1);
    } finally {
      await billing.close();
      await jazz.close();
    }
  },
);
