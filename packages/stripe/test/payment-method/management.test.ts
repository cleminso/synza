import { assert, it, expect, expectTypeOf, vi } from "@effect/vitest";
import { Effect } from "effect";

import { createSynza, SynzaError } from "synza";
import { createSynzaClient } from "synza/client";
import { createSynza as createEffect } from "synza/effect";

import { stripeProvider } from "#setup/provider.ts";

import { stripeClient } from "../customer/client.ts";

const customerId = "org";
const link = { id: customerId, upsertProviderCustomer: true };
const origin = "https://shop.example";
const destinations = { successUrl: "/saved", cancelUrl: "/cancel" };
const selection = { paymentMethodId: "pm_card" };
const card = {
  object: "payment_method",
  id: selection.paymentMethodId,
  type: "card",
  customer: "cus_org",
};
const selected = {
  object: "customer",
  id: "cus_org",
  invoice_settings: { default_payment_method: card.id },
};
const setup = {
  object: "checkout.session",
  id: "cs_setup",
  mode: "setup",
  status: "open",
  customer: "cus_org",
  url: "https://checkout.stripe.com/c/pay/cs_setup",
};

function options(respond: Parameters<typeof stripeClient>[0]) {
  const client = stripeClient((method, path, body, headers) => {
    if (method === "POST" && path === "/v1/customers")
      return Response.json({
        object: "customer",
        id: "cus_org",
        metadata: { synza_customer_id: body.get("metadata[synza_customer_id]") },
      });
    return respond(method, path, body, headers);
  });
  return {
    plans: [],
    storage: { type: "memory" },
    provider: stripeProvider({
      client,
      webhookSecret: "whsec_test",
      account: "acct_test",
      livemode: false,
    }),
    approvedReturnOrigins: [origin],
    returnUrlBase: origin,
  } as const;
}

// @lat: [[customer#Set the Customer default payment method]]
it("selects an existing card without a display observation and changes only the Customer default", async () => {
  const writes: object[] = [];
  const billing = createSynza(
    options((method, path, body) => {
      if (method === "GET" && path === "/v1/customers/cus_org/payment_methods/pm_card")
        return Response.json(card);
      writes.push({ method, path, ...Object.fromEntries(body) });
      return Response.json(selected);
    }),
  );
  try {
    const input = { customerId, ...selection };
    await billing.upsertCustomer({ id: customerId });
    await expect(billing.setDefaultPaymentMethod(input)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await billing.upsertCustomer(link);
    const result = await billing.setDefaultPaymentMethod(input);
    expect(result).toEqual({ status: "accepted" });
    expect(writes).toEqual([
      {
        method: "POST",
        path: "/v1/customers/cus_org",
        "invoice_settings[default_payment_method]": card.id,
      },
    ]);
    expect((await billing.listPaymentMethods({ customerId })).data).toEqual([]);
  } finally {
    await billing.close();
  }
});

// @lat: [[stripe#Manage saved cards]]
it.effect(
  "refuses missing, detached, foreign or mismatched methods before changing preferences",
  () =>
    Effect.gen(function* () {
      let response: Response;
      let writes = 0;
      const billing = yield* createEffect(
        options((method) => {
          if (method === "GET") return response;
          writes++;
          return Response.json(selected);
        }),
      );
      yield* billing.upsertCustomer(link);
      const select = billing.setDefaultPaymentMethod({ customerId, ...selection });
      for (const change of [
        { customer: null },
        { customer: "cus_other" },
        { type: "sepa_debit" },
      ]) {
        response = Response.json({ ...card, ...change });
        assert.strictEqual((yield* Effect.flip(select)).code, "NOT_FOUND");
      }
      response = Response.json({ ...card, id: "pm_other" });
      assert.strictEqual((yield* Effect.flip(select)).code, "INTERNAL_ERROR");
      response = Response.json(
        { error: { type: "invalid_request_error", code: "resource_missing" } },
        { status: 404 },
      );
      assert.strictEqual((yield* Effect.flip(select)).code, "NOT_FOUND");
      assert.strictEqual(writes, 0);
    }),
);

// @lat: [[stripe#Manage saved cards]]
it("separates lost setup navigation and failed reads from an unconfirmed preference write", async () => {
  let failRead = true;
  let result: object | undefined;
  let writes = 0;
  const billing = createSynza(
    options((method, path) => {
      if (method === "GET" && !failRead) return Response.json(card);
      if (path === "/v1/checkout/sessions" && !failRead) return Response.json(setup);
      if (method === "POST" && path === "/v1/customers/cus_org") {
        writes++;
        // The update reached Stripe, but the confirmation was truncated.
        return result ? Response.json(result) : new Response('{"object":"customer",');
      }
      return Response.json(
        { error: { type: "api_error", message: "private" } },
        { status: 503, headers: { "Stripe-Should-Retry": "false" } },
      );
    }),
  );
  try {
    await billing.upsertCustomer(link);
    const add = () => billing.addPaymentMethod({ customerId, ...destinations });
    const select = () => billing.setDefaultPaymentMethod({ customerId, ...selection });
    await expect(add()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    await expect(select()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(writes).toBe(0);
    failRead = false;
    expect(await add()).toEqual({ url: setup.url });
    await expect(select()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(writes).toBe(1);
    for (result of [
      { ...selected, id: "cus_other" },
      { ...selected, invoice_settings: { default_payment_method: "pm_other" } },
    ]) {
      const before = writes;
      await expect(select()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect(writes).toBe(before + 1);
    }
  } finally {
    await billing.close();
  }
});

// @lat: [[authorization#Host boundary]]
it("does not let setup authorization or a changed identify input select a different card", async () => {
  const actions: string[] = [];
  let allow = false;
  const calls: string[] = [];
  const changes: object[] = [];
  const billing = createSynza({
    ...options((method, path, body) => {
      calls.push(path);
      if (path === "/v1/checkout/sessions") return Response.json(setup);
      if (method === "POST") changes.push({ path, ...Object.fromEntries(body) });
      return Response.json(method === "GET" ? card : selected);
    }),
    identify: ({ action, input }) => {
      actions.push(action);
      if (action === "setDefaultPaymentMethod") {
        if (!allow) throw new SynzaError("FORBIDDEN");
        Object.assign(input, { paymentMethodId: "pm_other" });
      }
      return { id: customerId };
    },
  });
  const client = createSynzaClient<typeof billing>({ baseURL: `${origin}/synza` });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    billing.handler(new Request(url, init)),
  );
  try {
    await billing.upsertCustomer(link);
    await client.addPaymentMethod(destinations);
    await expect(client.setDefaultPaymentMethod(selection)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(calls).toEqual(["/v1/checkout/sessions"]);
    allow = true;
    expect(await client.setDefaultPaymentMethod(selection)).toEqual({ status: "accepted" });
    expect(actions).toEqual([
      "addPaymentMethod",
      "setDefaultPaymentMethod",
      "setDefaultPaymentMethod",
    ]);
    expect(calls).toContain("/v1/customers/cus_org/payment_methods/pm_card");
    expect(changes).toEqual([
      { path: "/v1/customers/cus_org", "invoice_settings[default_payment_method]": "pm_card" },
    ]);
  } finally {
    vi.unstubAllGlobals();
    await billing.close();
  }
});

// @lat: [[customer#Prepare a payment method]]
it("opens only card setup for a linked Customer without any purchases or agreements", async () => {
  const requests: object[] = [];
  const billing = createSynza(
    options((method, path, body) => {
      requests.push({ method, path, ...Object.fromEntries(body) });
      return Response.json(setup);
    }),
  );
  try {
    const input = { customerId, ...destinations };
    await expect(billing.addPaymentMethod(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await billing.getCustomer({ id: customerId })).toBeNull();
    await billing.upsertCustomer({ id: customerId });
    await expect(billing.addPaymentMethod(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await billing.upsertCustomer(link);
    const before = await billing.getCustomer({ id: customerId });
    const result = await billing.addPaymentMethod(input);
    expect(result).toEqual({ url: setup.url });
    expect(requests).toEqual([
      {
        method: "POST",
        path: "/v1/checkout/sessions",
        mode: "setup",
        customer: "cus_org",
        "allowed_payment_method_types[0]": "card",
        success_url: origin + "/saved",
        cancel_url: origin + "/cancel",
      },
    ]);
    expect(await billing.getCustomer({ id: customerId })).toEqual(before);
    expect((await billing.listPaymentMethods({ customerId })).data).toEqual([]);
    expect((await billing.listPurchases({ customerId })).data).toEqual([]);
  } finally {
    await billing.close();
  }
});

// @lat: [[stripe#Manage saved cards]]
it.effect(
  "rejects unrelated or unusable navigation and permits a fresh setup after lost evidence",
  () =>
    Effect.gen(function* () {
      let response: object = {};
      const billing = yield* createEffect(options(() => Response.json(response)));
      yield* billing.upsertCustomer(link);
      const input = { customerId, ...destinations };
      for (const change of [
        { mode: "payment" },
        { customer: "cus_other" },
        { status: "expired" },
        { url: "javascript:bad" },
      ]) {
        response = { ...setup, ...change };
        const error = yield* Effect.flip(billing.addPaymentMethod(input));
        assert.strictEqual(error.code, "INTERNAL_ERROR");
      }
      response = setup;
      assert.deepStrictEqual(yield* billing.addPaymentMethod(input), { url: setup.url });
    }),
);

// @lat: [[customer#Identify HTTP requests]]
it("approves both destinations before identification and never initializes a missing Customer", async () => {
  const identify = vi.fn(() => ({ id: customerId }));
  const billing = createSynza({ ...options(() => Response.json(setup)), identify });
  const client = createSynzaClient<typeof billing>({ baseURL: `${origin}/synza` });
  expectTypeOf(client.addPaymentMethod).parameter(0).not.toHaveProperty("customerId");
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    billing.handler(new Request(url, init)),
  );
  try {
    await expect(
      client.addPaymentMethod({ ...destinations, cancelUrl: "https://other.example" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      client.addPaymentMethod({ ...destinations, successUrl: "" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(identify).not.toHaveBeenCalled();
    await expect(client.addPaymentMethod(destinations)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await billing.getCustomer({ id: customerId })).toBeNull();
    await billing.upsertCustomer(link);
    expect(await client.addPaymentMethod(destinations)).toEqual({ url: setup.url });
    identify.mockImplementation(() => {
      throw new SynzaError("FORBIDDEN");
    });
    await expect(client.addPaymentMethod(destinations)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  } finally {
    vi.unstubAllGlobals();
    await billing.close();
  }
});
