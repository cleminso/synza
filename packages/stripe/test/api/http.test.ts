import { createJazz, memory } from "jazz-tools/backend";
import { expect, expectTypeOf, it, vi } from "vitest";

import { apiVersion } from "@synza/stripe";
import type { StripeAuthenticationAction } from "@synza/stripe";
import { createSynza, feature, plan, SynzaError } from "synza";
import { createSynzaClient } from "synza/client";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { stripeProvider } from "#setup/provider.ts";

import { free } from "../../../synza/test/customer/free.ts";
import { stripeClient } from "../customer/client.ts";
import { customerWithDefault } from "../payment-method/card.ts";
import { checkout } from "./checkout.ts";

// @lat: [[customer#Free defaults]]
it("authorizes subscribe and preserves consumption from the setup notification", async () => {
  const actions: string[] = [];
  const updated = vi.fn(async () => {
    await billing.report({ customerId: customer.id, featureId: "credits", amount: 4 });
  });
  const billing = createSynza({
    ...config,
    plans: [free],
    identify: ({ action }) => {
      actions.push(action);
      return customer;
    },
    on: { "customer.updated": updated },
  });
  const sdk = createSynzaClient<typeof billing>({ baseURL: `${origin}/synza` });
  expectTypeOf(sdk.subscribe).parameter(0).not.toHaveProperty("customerId");
  expectTypeOf(sdk.subscribe).parameter(0).toHaveProperty("planId").toEqualTypeOf<"free">();
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    billing.handler(new Request(url, init)),
  );
  try {
    await billing.syncCatalog();
    const result = await sdk.subscribe({ planId: free.id });
    expect(result).toEqual({ status: "accepted", paymentUrl: null });
    expect(actions).toEqual(["subscribe"]);
    expect(updated).toHaveBeenCalledTimes(1);
    expect(
      await billing.check({ customerId: customer.id, featureId: "credits", required: 7 }),
    ).toEqual({ allowed: false, balance: { remaining: 6n } });
  } finally {
    vi.unstubAllGlobals();
    await billing.close();
  }
});

// @lat: [[authorization#Host boundary]]
it("does not apply the command to a Customer recreated by the default handler", async () => {
  let recreated = false;
  const billing = createSynza({
    ...config,
    plans: [free],
    identify: () => customer,
    on: {
      "customer.updated": async () => {
        if (recreated) return;
        recreated = true;
        await billing.deleteCustomer(customer);
        await billing.upsertCustomer({ ...customer, name: "Replacement" });
      },
    },
  });
  try {
    await billing.syncCatalog();
    const response = await billing.handler(command("subscribe", { planId: free.id }));
    expect(response.status).toBe(409);
    expect(await billing.getCustomer(customer)).toMatchObject({
      name: "Replacement",
      subscriptions: [{ planId: free.id }],
    });
  } finally {
    await billing.close();
  }
});

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
it("rejects Free billing options on Start and reselection and rejects unauthorized setup", async () => {
  const manual = plan({ id: "manual" });
  const identify = vi.fn(() => {
    throw new SynzaError("FORBIDDEN");
  });
  const billing = createSynza({ ...config, plans: [manual], identify });
  const input = { customerId: customer.id, planId: manual.id };
  try {
    await billing.syncCatalog();
    expect((await billing.handler(command("subscribe", { planId: manual.id }))).status).toBe(403);
    expect(await billing.getCustomer(customer)).toBeNull();
    await billing.upsertCustomer(customer);
    for (const existing of [false, true]) {
      if (existing)
        expect(await billing.subscribe({ ...input, forceCheckout: false })).toEqual({
          status: "accepted",
          paymentUrl: null,
        });
      const invalid: object[] = [
        { interval: "month" },
        { intervalCount: 1 },
        { forceCheckout: true },
        { timing: "immediate" },
      ];
      for (const options of invalid) {
        await expect(billing.subscribe({ ...input, ...options })).rejects.toMatchObject({
          code: "INVALID_INPUT",
        });
      }
      expect((await billing.getCustomer(customer))?.subscriptions).toHaveLength(existing ? 1 : 0);
    }
  } finally {
    await billing.close();
  }
});

// @lat: [[billingApi#Client commands]]
it("resolves the browser Customer through the mounted handler", async () => {
  const billing = createSynza({
    ...config,
    plans: [free],
    basePath: "/café",
    identify: () => customer,
  });
  const sdk = createSynzaClient<typeof billing>({ baseURL: `${origin}/café///` });
  expectTypeOf(sdk.purchase).parameter(0).not.toHaveProperty("customerId");
  type Purchase = Parameters<typeof sdk.purchase>[0];
  type PurchaseResult = Awaited<ReturnType<typeof sdk.purchase>>;
  expectTypeOf<
    Extract<PurchaseResult, { requiredAction: unknown }>["requiredAction"]
  >().toEqualTypeOf<StripeAuthenticationAction>();
  // @lat: [[purchase#Buy a Plan]]
  expectTypeOf<{ planId: "free" }>().toExtend<Purchase>();
  expectTypeOf<{ purchaseId: string }>().toExtend<Purchase>();
  expectTypeOf<{ planId: "unknown" }>().not.toExtend<Purchase>();
  expectTypeOf<{ planId: "free"; interaction: "unattended" }>().not.toExtend<Purchase>();
  expectTypeOf<{ planId: "free"; purchaseId: string }>().not.toExtend<Purchase>();
  expectTypeOf<{ purchaseId: string; quantity: number }>().not.toExtend<Purchase>();
  expectTypeOf<{}>().not.toExtend<Purchase>();
  expectTypeOf<{ purchaseId: string; requestId: string }>().not.toExtend<Purchase>();

  type Trusted = Parameters<typeof billing.purchase>[0];
  type Customer = { customerId: string };
  type Continuation = Customer & { purchaseId: string };
  expectTypeOf<Customer & { planId: string; interaction: "unattended" }>().toExtend<Trusted>();
  expectTypeOf<Continuation>().toExtend<Trusted>();
  expectTypeOf<Customer>().not.toExtend<Trusted>();
  expectTypeOf<Continuation & { planId: string }>().not.toExtend<Trusted>();
  expectTypeOf<Continuation & { quantity: number }>().not.toExtend<Trusted>();
  expectTypeOf<Continuation & { requestId: string }>().not.toExtend<Trusted>();
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    billing.handler(new Request(url, init)),
  );
  try {
    await billing.syncCatalog();
    const error = await sdk.purchase({ planId: "free" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SynzaError);
    expect(error).toMatchObject({ code: "INVALID_INPUT", status: 400 });
    expect(await billing.getCustomer(customer)).toMatchObject({
      id: customer.id,
      subscriptions: [{ planId: free.id }],
    });
  } finally {
    vi.unstubAllGlobals();
    await billing.close();
  }
});

// @lat: [[billingApi#Customer resolution]]
it("executes for the same Customer ID that passed authorization", async () => {
  let reads = 0;
  const billing = createSynza({
    ...config,
    plans: [free],
    identify: () => ({
      get id() {
        return ++reads === 1 ? customer.id : "other";
      },
    }),
  });
  try {
    await billing.syncCatalog();
    const response = await billing.handler(
      command("purchase", { planId: free.id, customerId: customer.id }),
    );
    expect(response.status).toBe(400);
    expect(await billing.getCustomer(customer)).toMatchObject(customer);
    expect(await billing.getCustomer({ id: "other" })).toBeNull();
  } finally {
    await billing.close();
  }
});

// @lat: [[billingApi#Shared errors]]
it("checks the mounted route, method, media type and command before identification", async () => {
  const identify = vi.fn(() => customer);
  const billing = createSynza({ ...config, basePath: "/billing", identify });
  try {
    const url = `${origin}/billing/api/purchase`;
    expect((await billing.handler(command("purchase"))).status).toBe(404);
    const method = await billing.handler(new Request(url));
    expect(method.status).toBe(405);
    expect(method.headers.get("Allow")).toBe("POST");
    const text = new Request(url, { method: "POST", body: JSON.stringify(selection) });
    expect((await billing.handler(text)).status).toBe(415);
    for (const body of [
      "{",
      "null",
      "{}",
      '{"planId":"go","amount":1}',
      '{"planId":"go","interaction":"unattended"}',
      '{"purchaseId":"ce68ecfb-5888-49a2-9482-0a9c152bb324","interaction":"unattended"}',
      '{"purchaseId":"x"}',
      '{"requestId":"recharge","purchaseId":"ce68ecfb-5888-49a2-9482-0a9c152bb324"}',
      '{"planId":"go","purchaseId":"ce68ecfb-5888-49a2-9482-0a9c152bb324"}',
    ]) {
      const response = await billing.handler(new Request(url, { method: "POST", headers, body }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ code: "INVALID_INPUT", message: expect.any(String) });
    }
    expect(identify).not.toHaveBeenCalled();
    expect(await billing.getCustomer(customer)).toBeNull();
  } finally {
    await billing.close();
  }
});

// @lat: [[authorization#Host boundary#HTTP controls]]
it("requires an exact approved Origin with cookies, even with a same-origin Referer", async () => {
  const identify = vi.fn(() => customer);
  const billing = createSynza({ ...config, identify });
  try {
    for (const value of [undefined, "null", `${origin}/path`, "https://other.example"]) {
      const request = command("purchase");
      request.headers.set("Cookie", "session=test");
      request.headers.set("Referer", origin);
      if (value) request.headers.set("Origin", value);
      expect((await billing.handler(request)).status).toBe(403);
    }
    expect(identify).not.toHaveBeenCalled();
    expect(await billing.getCustomer(customer)).toBeNull();
  } finally {
    await billing.close();
  }
});

// @lat: [[billingApi#Customer resolution]]
it("rejects missing identification and sanitizes host failures", async () => {
  const anonymous = createSynza(config);
  const billing = createSynza({
    ...config,
    identify: async ({ input }) => {
      if (!("planId" in input)) throw new SynzaError("FORBIDDEN");
      if (input.planId === "denied") throw new SynzaError("FORBIDDEN");
      if (input.planId === "go") return null;
      if (input.planId === "defect")
        return {
          get id(): string {
            throw new Error("private");
          },
        };
      throw new Error("private");
    },
  });
  try {
    for (const action of ["purchase", "subscribe", "cancel", "resume"])
      expect((await anonymous.handler(command(action))).status).toBe(401);
    expect((await billing.handler(command("purchase"))).status).toBe(401);
    expect((await billing.handler(command("purchase", { planId: "denied" }))).status).toBe(403);
    expect(await billing.getCustomer(customer)).toBeNull();
    for (const planId of ["other", "defect"]) {
      const failure = await billing.handler(command("purchase", { planId }));
      expect(failure.status).toBe(500);
      expect(await failure.json()).toEqual({
        code: "INTERNAL_ERROR",
        message: expect.not.stringContaining("private"),
      });
    }
  } finally {
    await Promise.all([anonymous.close(), billing.close()]);
  }
});

// @lat: [[billingApi#Customer resolution]]
it("does not let identify replace a mismatched Customer claim", async () => {
  const billing = createSynza({
    ...config,
    identify: ({ input }) => {
      Object.assign(input, { customerId: customer.id });
      return customer;
    },
  });
  try {
    const mismatch = command("purchase", { ...selection, customerId: "other" });
    expect((await billing.handler(mismatch)).status).toBe(403);
    expect(await billing.getCustomer(customer)).toBeNull();
  } finally {
    await billing.close();
  }
});

// @lat: [[customer#Identify HTTP requests]]
it("rejects mismatches and denied destinations before setup", async () => {
  const frontend = "https://app.example";
  const billing = createSynza({
    ...config,
    trustedRequestOrigins: [frontend],
    identify: () => customer,
  });
  try {
    const mismatch = command("purchase", { ...selection, customerId: "other" });
    expect((await billing.handler(mismatch)).status).toBe(403);
    const denied = command("purchase", { ...selection, successUrl: frontend });
    expect((await billing.handler(denied)).status).toBe(403);
    expect(await billing.getCustomer(customer)).toBeNull();
    expect(await billing.getCustomer({ id: "other" })).toBeNull();
  } finally {
    await billing.close();
  }
});

// @lat: [[customer#Identify HTTP requests]]
it("keeps setup for an unknown Purchase Plan", async () => {
  const action = "purchase";
  const profile = { ...customer, name: "Acme" };
  const identify = vi.fn(() => profile);
  const frontend = "https://app.example";
  const updated = vi.fn();
  const billing = createSynza({
    ...config,
    plans: [free],
    trustedRequestOrigins: [frontend],
    identify,
    on: { "customer.updated": updated },
  });
  try {
    await billing.syncCatalog();
    for (const allowedOrigin of [frontend, origin]) {
      const input = { ...selection, customerId: customer.id };
      const request = command(action, input);
      request.headers.set("Cookie", "session=test");
      request.headers.set("Origin", allowedOrigin);
      const response = await billing.handler(request);
      expect(identify).toHaveBeenLastCalledWith({ action, input, request });
      expect(request.bodyUsed).toBe(true);
      expect(response.status).toBe(404);
      expect(await billing.getCustomer(customer)).toMatchObject({
        ...profile,
        subscriptions: [{ planId: free.id }],
      });
      expect(updated).toHaveBeenCalledTimes(1);
    }
  } finally {
    await billing.close();
  }
});

// @lat: [[customer#Identify HTTP requests]]
it("requires an existing Customer for Purchase continuation", async () => {
  const { options, calls } = checkout();
  const updated = vi.fn();
  const billing = createSynza({
    ...options,
    storage: { type: "memory" },
    identify: ({ action, input }) => {
      if (action === "purchase") Object.assign(input, { purchaseId: undefined, planId: "other" });
      return { ...customer, name: "Second" };
    },
    on: { "customer.updated": updated },
  });
  const missing = { purchaseId: "ce68ecfb-5888-49a2-9482-0a9c152bb324" };
  try {
    await billing.syncCatalog();
    calls.length = 0;
    const response = await billing.handler(command("purchase", missing));
    expect(response.status).toBe(404);
    expect(await billing.getCustomer(customer)).toBeNull();
    expect(updated).not.toHaveBeenCalled();
    await billing.upsertCustomer({ ...customer, name: "First", email: "a@example.com" });
    expect((await billing.handler(command("purchase", missing))).status).toBe(404);
    expect(await billing.getCustomer(customer)).toMatchObject({
      name: "Second",
      email: "a@example.com",
    });
    expect(updated).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([]);
  } finally {
    await billing.close();
  }
});

// @lat: [[webhook#When handlers run]]
it.each(["read", "delete", "replace"])(
  "observes setup handler changes before Purchase admission: %s",
  async (action) => {
    const { options, calls } = checkout();
    const other = plan({
      id: "other",
      group: "extra",
      includes: [feature({ id: "flag", kind: "boolean" })()],
    });
    const jazz = createJazz({ app, permissions, store: memory() });
    const observed: string[][] = [];
    let originalId: string | undefined;
    let completed = false;
    const observer = (await jazz.createClient()).db;
    const billing = createSynza({
      ...options,
      plans: [...options.plans, other],
      storage: { type: "host", load: () => ({ jazz, app }) },
      identify: () => customer,
      on: {
        "customer.updated": async () => {
          const saved = await billing.getCustomer(customer);
          observed.push(saved?.subscriptions.map((row) => row.planId).sort() ?? []);
          if (observed.length !== 1) return;
          if (action === "delete" || action === "replace") {
            originalId = (await observer.all(app.synza_customer))[0].id;
            await billing.deleteCustomer(customer);
            if (action === "replace")
              await billing.upsertCustomer({ ...customer, name: "Replacement" });
          }
          completed = true;
        },
      },
    });
    try {
      await billing.syncCatalog();
      calls.length = 0;
      const response = await billing.handler(command("purchase", { planId: other.id }));
      const deleted = action === "delete";
      expect(completed).toBe(true);
      if (action === "replace") {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ code: "CONFLICT" });
        expect(observed).toEqual([["free"], ["free"]]);
        const owners = await observer.all(app.synza_customer);
        expect(owners).toMatchObject([{ customerId: customer.id, name: "Replacement" }]);
        expect(owners[0].id).not.toBe(originalId);
        const assignments = await observer.all(app.synza_subscription);
        expect(assignments).toMatchObject([{ synzaCustomerId: owners[0].id, phase: "accepted" }]);
        expect(await observer.all(app.synza_entitlement)).toMatchObject([
          { synzaCustomerId: owners[0].id, subscriptionId: assignments[0].id, balance: 10n },
        ]);
        expect(calls).toEqual([]);
        return;
      }
      expect(observed).toEqual([["free"]]);
      expect(response.status).toBe(deleted ? 409 : 400);
      if (deleted) expect(await response.json()).toMatchObject({ code: "CONFLICT" });
      expect(await observer.all(app.synza_customer)).toHaveLength(deleted ? 0 : 1);
      expect(await observer.all(app.synza_subscription)).toHaveLength(deleted ? 0 : 1);
      expect(await observer.all(app.synza_entitlement)).toHaveLength(deleted ? 0 : 1);
      const activations = app.synza_activity_log.where({ kind: "subscription.activated" });
      expect(await observer.all(activations)).toHaveLength(1);
      expect(calls).toEqual([]);
    } finally {
      await billing.close();
      await jazz.close();
    }
  },
);

// @lat: [[customer#Identify HTTP requests]]
it("keeps setup across rejected quantity, provider failure and Purchase retries", async () => {
  let name = "First";
  let creates = 0;
  let charges = 0;
  const updates: string[][] = [];
  const payment = {
    object: "payment_intent",
    id: "pi_org",
    customer: "cus_org",
    currency: "usd",
    amount: 200,
    amount_received: 200,
    status: "succeeded",
    metadata: { synza_purchase_id: "" },
  };
  const provider = stripeProvider({
    account: "acct_test",
    livemode: false,
    webhookSecret,
    client: stripeClient((method, path, body) => {
      switch (`${method} ${path}`) {
        case "POST /v1/products":
          return Response.json({ id: "prod_org" });
        case "POST /v1/prices":
          return Response.json({ id: "price_org" });
        case "POST /v1/customers":
          creates++;
          if (creates === 1)
            return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
          return Response.json({
            object: "customer",
            id: "cus_org",
            metadata: { synza_customer_id: body.get("metadata[synza_customer_id]") },
          });
        case "GET /v1/customers/cus_org":
          return customerWithDefault("cus_org", "pm_card");
        case "POST /v1/payment_intents":
          charges++;
          payment.metadata.synza_purchase_id = body.get("metadata[synza_purchase_id]") ?? "";
          return Response.json(payment);
        default:
          throw new Error(path);
      }
    }),
  });
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    storage: { type: "host", load: () => ({ jazz, app }) },
    provider,
    plans: [plan({ id: "pack", allowQuantity: true, prices: [{ amount: 2 }] }), free],
    on: {
      "customer.updated": ({ payload }) => {
        updates.push(payload.subscriptions.map((row) => row.planId));
      },
    },
    identify: () => ({
      ...customer,
      name,
      ...(name === "First" ? { email: "a@example.com" } : {}),
    }),
  });
  const send = (body: object) => billing.handler(command("purchase", body));
  const intent = { planId: "pack", requestId: "one" };
  try {
    const observer = (await jazz.createClient()).db;
    await billing.syncCatalog();
    expect((await send({ ...intent, quantity: 500_000 })).status).toBe(400);
    expect(creates).toBe(0);
    expect(charges).toBe(0);
    expect(await observer.all(app.synza_purchase)).toEqual([]);
    expect(await billing.getCustomer(customer)).toMatchObject({ name, email: "a@example.com" });
    expect(await observer.all(app.synza_subscription)).toHaveLength(1);
    expect(await observer.all(app.synza_entitlement)).toHaveLength(1);
    const activity = await observer.all(app.synza_activity_log);
    expect(activity.map((row) => row.kind).sort()).toEqual([
      "customer.created",
      "subscription.activated",
    ]);
    // @lat: [[customer#Free defaults]]
    expect(updates).toEqual([["free"]]);
    const usage = { customerId: customer.id, featureId: "credits" };
    expect(await billing.report(usage)).toEqual({ success: true, consumed: 1n });
    const assignments = await observer.all(app.synza_subscription);
    const grants = await observer.all(app.synza_entitlement);
    expect(await (await send(intent)).json()).toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(await billing.getCustomer(customer)).toMatchObject({ name, email: "a@example.com" });
    expect(charges).toBe(0);
    // @lat: [[webhook#When handlers run]]
    expect(updates).toEqual([["free"]]);
    expect((await send(intent)).status).toBe(200);
    expect(updates).toEqual([["free"], ["free"]]);
    expect(await billing.getCustomer(customer)).toMatchObject({ name, email: "a@example.com" });
    name = "Second";
    for (const body of [intent, { purchaseId: payment.metadata.synza_purchase_id }]) {
      name += "!";
      expect((await send(body)).status).toBe(200);
      expect(await billing.getCustomer(customer)).toMatchObject({ name, email: "a@example.com" });
    }
    expect(creates).toBe(2);
    expect(charges).toBe(1);
    expect(updates).toEqual([["free"], ["free"]]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
    expect(await observer.all(app.synza_subscription)).toEqual(assignments);
    expect(await observer.all(app.synza_entitlement)).toEqual(grants);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it("keeps unhandled recurring deliveries retryable without fulfilling a Purchase", async () => {
  const { options, calls, event, subscription, session, pay } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    const observer = (await jazz.createClient()).db;
    pay();
    for (const [type, resource] of [
      ["checkout.session.completed", session],
      ["customer.subscription.updated", subscription],
      ["subscription_schedule.updated", { object: "subscription_schedule", id: "sub_sched_one" }],
    ] as const) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        const response = await billing.handler(event(type, resource));
        expect(response.status).toBe(500);
        const receipts = await observer.all(
          app.synza_stripe_webhook_event.where({ eventType: type }),
        );
        expect(receipts).toMatchObject([
          { status: "failed", processedAt: null, attemptCount: attempt },
        ]);
      }
    }
    expect(await observer.all(app.synza_purchase)).toEqual([]);
    expect(await observer.all(app.synza_entitlement)).toEqual([]);
    expect(calls).toEqual([]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[webhookProcessing#Delivery verification]]
it("verifies the exact Stripe body without browser identification or JSON media checks", async () => {
  const billing = createSynza({ ...config, basePath: "/" });
  const payload = JSON.stringify(
    {
      object: "event",
      id: "evt_test",
      type: "charge.created",
      api_version: apiVersion,
      created: 100,
      livemode: false,
      data: { object: {} },
    },
    null,
    2,
  );
  const signature = client.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
  const deliver = (body: string) =>
    billing.handler(
      new Request(`${origin}/webhook`, {
        method: "POST",
        headers: { "Stripe-Signature": signature, Cookie: "session=test" },
        body,
      }),
    );
  try {
    expect((await deliver(`${payload} `)).status).toBe(400);
    expect((await deliver(payload)).ok).toBe(true);
  } finally {
    await billing.close();
  }
});

const origin = "https://api.example";
const customer = { id: "org" };
const selection = { planId: "go" };
const headers = { "Content-Type": "application/json; charset=utf-8" };
const client = stripeClient(() => {
  throw new Error("Unexpected Stripe request");
});
const webhookSecret = "whsec_test";
const config = {
  plans: [],
  storage: { type: "memory" },
  provider: stripeProvider({ client, webhookSecret, account: "acct_test", livemode: false }),
} as const;

function command(action: string, input: object = selection) {
  return new Request(`${origin}/synza/api/${action}`, {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });
}
