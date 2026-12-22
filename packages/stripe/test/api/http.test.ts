import { createJazz, memory } from "jazz-tools/backend";
import { expect, expectTypeOf, it, vi } from "vitest";

import { apiVersion, stripe } from "@synza/stripe";
import type { StripeAuthenticationAction } from "@synza/stripe";
import { createSynza, SynzaError } from "synza";
import { plan } from "synza/catalog";
import { createSynzaClient } from "synza/client";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { free } from "../../../synza/test/customer/free.ts";
import { stripeClient } from "../customer/client.ts";
import { customerWithDefault } from "../payment-method/card.ts";

// @lat: [[billingApi#Client commands]]
it("resolves the browser Customer through the mounted handler", async () => {
  const billing = createSynza({
    ...config,
    plans: [free],
    basePath: "/café",
    identify: () => customer,
  });
  const sdk = createSynzaClient<typeof billing>({ baseURL: `${origin}/café///` });
  expectTypeOf(sdk.subscribe).parameter(0).toHaveProperty("planId").toEqualTypeOf<"free">();
  expectTypeOf(sdk.subscribe).parameter(0).not.toHaveProperty("customerId");
  type Purchase = Parameters<typeof sdk.purchase>[0];
  type PurchaseResult = Awaited<ReturnType<typeof sdk.purchase>>;
  type SubscriptionResult = Awaited<ReturnType<typeof sdk.subscribe>>;
  expectTypeOf<
    Extract<PurchaseResult, { requiredAction: unknown }>["requiredAction"]
  >().toEqualTypeOf<StripeAuthenticationAction>();
  expectTypeOf<
    Extract<SubscriptionResult, { requiredAction: unknown }>["requiredAction"]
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
    await billing.publishCatalog({ approve: () => true });
    expect(await sdk.subscribe({ planId: "free" })).toEqual({
      status: "accepted",
      paymentUrl: null,
    });
    expect(await billing.getCustomer(customer)).toMatchObject({ id: customer.id });
    const error = await sdk.cancel({ planId: "free" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SynzaError);
    expect(error).toMatchObject({ code: "CONFLICT", status: 409 });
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
    await billing.publishCatalog({ approve: () => true });
    const response = await billing.handler(
      command("subscribe", { planId: free.id, customerId: customer.id }),
    );
    expect(response.status).toBe(200);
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
    for (const action of ["purchase", "subscribe", "cancel", "resume"]) {
      expect((await anonymous.handler(command(action))).status).toBe(401);
    }
    expect((await billing.handler(command("purchase"))).status).toBe(401);
    expect((await billing.handler(command("purchase", { planId: "denied" }))).status).toBe(403);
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
it("rejects mismatches, denied destinations and unavailable offers without Customer changes", async () => {
  const identify = vi.fn(() => ({ ...customer, name: "Acme" }));
  const frontend = "https://app.example";
  const billing = createSynza({ ...config, approvedRequestOrigins: [frontend], identify });
  try {
    const mismatch = command("purchase", { ...selection, customerId: "other" });
    expect((await billing.handler(mismatch)).status).toBe(403);
    const denied = command("purchase", { ...selection, successUrl: frontend });
    expect((await billing.handler(denied)).status).toBe(403);
    expect(await billing.getCustomer(customer)).toBeNull();
    expect(await billing.getCustomer({ id: "other" })).toBeNull();
    for (const allowedOrigin of [frontend, origin]) {
      const input = { ...selection, customerId: customer.id };
      const request = command("purchase", input);
      request.headers.set("Cookie", "session=test");
      request.headers.set("Origin", allowedOrigin);
      const response = await billing.handler(request);
      expect(identify).toHaveBeenLastCalledWith({ action: "purchase", input, request });
      expect(request.bodyUsed).toBe(true);
      expect(response.status).toBe(404);
      expect(await billing.getCustomer(customer)).toBeNull();
    }
  } finally {
    await billing.close();
  }
});

// @lat: [[customer#Identify HTTP requests]]
it("creates only for an admitted Purchase and refreshes the original profile on continuation", async () => {
  let name = "First";
  let creates = 0;
  let charges = 0;
  const setups: string[] = [];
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
  const provider = stripe({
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
        setups.push(...payload.subscriptions.map((row) => row.planId));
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
  const missing = { purchaseId: "ce68ecfb-5888-49a2-9482-0a9c152bb324" };
  try {
    await billing.publishCatalog({ approve: () => true });
    expect((await send(missing)).status).toBe(404);
    expect(await billing.getCustomer(customer)).toBeNull();
    expect((await send({ ...intent, quantity: 500_000 })).status).toBe(400);
    expect(creates).toBe(0);
    expect(await billing.getCustomer(customer)).toBeNull();
    expect(await jazz.db.all(app.synza_subscription)).toEqual([]);
    expect(await jazz.db.all(app.synza_entitlement)).toEqual([]);
    expect(await jazz.db.all(app.synza_activity_log)).toEqual([]);
    expect(setups).toEqual([]);
    expect(await (await send(intent)).json()).toMatchObject({ code: "OUTCOME_UNKNOWN" });
    // @lat: [[customer#Free defaults]]
    expect(setups).toEqual(["free"]);
    const usage = { customerId: customer.id, featureId: "credits" };
    expect(await billing.report(usage)).toEqual({ success: true, consumed: 1n });
    const assignments = await jazz.db.all(app.synza_subscription);
    const grants = await jazz.db.all(app.synza_entitlement);
    expect(await billing.getCustomer(customer)).toMatchObject({ name, email: "a@example.com" });
    expect(charges).toBe(0);
    expect((await send(intent)).status).toBe(200);
    expect(await billing.getCustomer(customer)).toMatchObject({ name, email: "a@example.com" });
    name = "Second";
    expect((await send(missing)).status).toBe(404);
    expect(await billing.getCustomer(customer)).toMatchObject({ name: "First" });
    for (const body of [intent, { purchaseId: payment.metadata.synza_purchase_id }]) {
      name += "!";
      expect((await send(body)).status).toBe(200);
      expect(await billing.getCustomer(customer)).toMatchObject({ name, email: "a@example.com" });
    }
    expect(creates).toBe(2);
    expect(charges).toBe(1);
    expect(setups).toEqual(["free"]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
    expect(await jazz.db.all(app.synza_subscription)).toEqual(assignments);
    expect(await jazz.db.all(app.synza_entitlement)).toEqual(grants);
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
  provider: stripe({ client, webhookSecret, account: "acct_test", livemode: false }),
} as const;

function command(action: string, input: object = selection) {
  return new Request(`${origin}/synza/api/${action}`, {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });
}
