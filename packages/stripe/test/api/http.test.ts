import { expect, it, vi } from "vitest";

import { apiVersion, stripe } from "@synza/stripe";
import { createSynza, SynzaError } from "synza";

import { stripeClient } from "../customer/client.ts";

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
    const invalidCycle = new Request(`${origin}/billing/api/subscribe`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...selection, intervalCount: 0 }),
    });
    expect((await billing.handler(invalidCycle)).status).toBe(400);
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
    expect((await anonymous.handler(command("purchase"))).status).toBe(401);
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

// @lat: [[customer#Identify HTTP requests]]
it("checks Customer identity and destinations before saving the authorized profile", async () => {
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
      expect(await billing.getCustomer(customer)).toMatchObject({ name: "Acme" });
    }
  } finally {
    await billing.close();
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
