import { assert, expect, expectTypeOf, it, vi } from "@effect/vitest";
import { Effect, Exit, Fiber } from "effect";
import { createJazz, memory } from "jazz-tools/backend";

import { createSynza, SynzaError } from "synza";
import { createSynzaClient } from "synza/client";
import { createSynza as createEffect } from "synza/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { stripeProvider } from "#setup/provider.ts";

import { free } from "../../../synza/test/customer/free.ts";
import { setupPlanChange, usage } from "../api/checkout.ts";
import { simulateSchedule } from "../api/schedule.ts";
import { stripeClient } from "./client.ts";

const customerId = "org";
const origin = "https://shop.test";
const returnUrlBase = `${origin}/account/billing?tab=cards`;
const sessions = "/v1/billing_portal/sessions";
const url = "https://billing.stripe.com/p/session?secret=example";
const customer = { id: customerId };

function options(respond: Parameters<typeof stripeClient>[0]) {
  return {
    plans: [],
    storage: { type: "memory" },
    provider: stripeProvider({
      client: stripeClient(respond),
      webhookSecret: "whsec_test",
      account: "acct_test",
      livemode: false,
    }),
    returnUrlBase,
    approvedReturnOrigins: [origin],
  } as const;
}

function created(body: URLSearchParams, id = "cus_org") {
  return Response.json({
    object: "customer",
    id,
    metadata: { synza_customer_id: body.get("metadata[synza_customer_id]") },
  });
}

function session(body: URLSearchParams, changes: object = {}) {
  return Response.json({
    object: "billing_portal.session",
    id: "bps_test",
    customer: body.get("customer"),
    return_url: body.get("return_url"),
    url,
    ...changes,
  });
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((open) => {
    resolve = open;
  });
  return { promise, resolve };
}

function request(input: object) {
  return new Request(`${origin}/synza/api/customerPortal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

// @lat: [[openCustomerPortal#Open a session]]
it("binds an existing Customer once and opens independent sessions without financial effects", async () => {
  const jazz = createJazz({ app, permissions, store: memory() });
  const calls: object[] = [];
  const billing = createSynza({
    ...options((method, path, body) => {
      calls.push({ method, path, ...Object.fromEntries(body) });
      return path === "/v1/customers" ? created(body) : session(body);
    }),
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await expect(billing.customerPortal({ customerId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await billing.upsertCustomer({ ...customer, name: "Acme" });
    const db = (await jazz.createClient()).db;
    const activity = await db.all(app.synza_activity_log);
    const result = await billing.customerPortal({ customerId });
    expect(result).toEqual({ url });
    expect(await billing.customerPortal({ customerId, returnUrl: "/orders" })).toEqual({ url });
    expect(calls).toEqual([
      expect.objectContaining({ method: "POST", path: "/v1/customers", name: "Acme" }),
      { method: "POST", path: sessions, customer: "cus_org", return_url: returnUrlBase },
      { method: "POST", path: sessions, customer: "cus_org", return_url: `${origin}/orders` },
    ]);
    expect(await db.all(app.synza_activity_log)).toEqual(activity);
    expect(await db.all(app.synza_subscription)).toEqual([]);
    expect(await db.all(app.synza_purchase)).toEqual([]);
    expect(await db.all(app.synza_entitlement)).toEqual([]);
    const [owner] = await db.all(app.synza_customer);
    db.insert(app.synza_stripe_customer, {
      synzaCustomerId: owner.id,
      stripeCustomerId: "cus_other",
    });
    await expect(billing.customerPortal({ customerId })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(calls).toHaveLength(3);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[billingApi#Return destinations]]
it("does not fall back to the approved default for a rejected override", async () => {
  const remote = vi.fn(() => Response.json({}));
  const identify = vi.fn(() => customer);
  const billing = createSynza({ ...options(remote), identify });
  try {
    const returnUrl = "https://other.test/";
    await expect(billing.customerPortal({ customerId, returnUrl })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect((await billing.handler(request({ returnUrl }))).status).toBe(403);
    expect(identify).not.toHaveBeenCalled();
    expect(await billing.getCustomer(customer)).toBeNull();
    expect(remote).not.toHaveBeenCalled();
  } finally {
    await billing.close();
  }
});

// @lat: [[openCustomerPortal#Safety guarantees]]
it("preserves paid access, consumption and accepted future intent", async () => {
  const fixture = await setupPlanChange();
  simulateSchedule(fixture);
  const calls: string[] = [];
  const billing = createSynza({
    ...options((_, path, body) => {
      calls.push(path);
      return session(body);
    }),
    plans: fixture.billing.options.plans,
    storage: { type: "host", load: () => ({ jazz: fixture.jazz, app }) },
  });
  try {
    expect(
      await fixture.billing.subscribe({ customerId, planId: "go", intervalCount: 3 }),
    ).toMatchObject({ status: "accepted" });
    await fixture.billing.report(usage);
    expect(
      await fixture.billing.subscribe({
        customerId,
        planId: "plus",
        interval: "year",
        intervalCount: 1,
      }),
    ).toMatchObject({ status: "scheduled" });
    const before = await fixture.subscriptionState();
    expect(before.assignments).toContainEqual(expect.objectContaining({ phase: "scheduled" }));
    expect(before.grants).toContainEqual(expect.objectContaining({ balance: 99n }));
    expect(await billing.customerPortal({ customerId })).toEqual({ url });
    expect(await fixture.subscriptionState()).toEqual(before);
    expect(calls).toEqual([sessions]);
  } finally {
    await billing.close();
    await fixture.close();
  }
});

// @lat: [[billingApi#Return destinations]]
it("rejects invalid destinations and denied management before HTTP setup", async () => {
  const remote = vi.fn(() => Response.json({}));
  const identify = vi.fn(() => {
    throw new SynzaError("FORBIDDEN");
  });
  const billing = createSynza({ ...options(remote), returnUrlBase: undefined, identify });
  try {
    for (const returnUrl of [undefined, "/relative", "//bad.test", "https://other.test"]) {
      const input = { returnUrl };
      const code = returnUrl === "https://other.test" ? "FORBIDDEN" : "INVALID_INPUT";
      await expect(billing.customerPortal({ customerId, ...input })).rejects.toMatchObject({
        code,
      });
      expect(await (await billing.handler(request(input))).json()).toMatchObject({ code });
    }
    expect(identify).not.toHaveBeenCalled();
    expect((await billing.handler(request({ returnUrl: origin }))).status).toBe(403);
    expect(identify).toHaveBeenCalledWith(expect.objectContaining({ action: "customerPortal" }));
    expect(await billing.getCustomer(customer)).toBeNull();
    expect(remote).not.toHaveBeenCalled();
  } finally {
    await billing.close();
  }
});

// @lat: [[openCustomerPortal#Failures and retries]]
it("stops before a session when Customer creation is uncertain", async () => {
  const calls: string[] = [];
  const billing = createSynza({
    ...options((_, path, body) => {
      calls.push(path);
      if (calls.length === 1)
        return Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
      return path === "/v1/customers" ? created(body) : session(body);
    }),
    identify: () => customer,
  });
  try {
    expect(await (await billing.handler(request({}))).json()).toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(calls).toEqual(["/v1/customers"]);
    expect(await billing.customerPortal({ customerId })).toEqual({ url });
    expect(calls).toEqual(["/v1/customers", "/v1/customers", sessions]);
  } finally {
    await billing.close();
  }
});

// @lat: [[openCustomerPortal#Failures and retries]]
it("keeps HTTP setup and Free usage after uncertainty and refreshes only the local profile", async () => {
  const calls: string[] = [];
  const keys: (string | null)[] = [];
  const destinations: (string | null)[] = [];
  let first = true;
  const billing = createSynza({
    ...options((_, path, body, headers) => {
      calls.push(path);
      if (path === "/v1/customers") return created(body);
      keys.push(headers.get("idempotency-key"));
      destinations.push(body.get("return_url"));
      if (first) throw new Error("lost response");
      return session(body);
    }),
    plans: [free],
    identify: ({ action, input }) => {
      if (action !== "customerPortal") return null;
      Object.assign(input, { returnUrl: "https://other.test" });
      return first ? { ...customer, email: "org@example.org" } : { ...customer, name: "Updated" };
    },
  });
  const sdk = createSynzaClient<typeof billing>({ baseURL: `${origin}/synza` });
  expectTypeOf(sdk.customerPortal).parameter(0).not.toHaveProperty("customerId");
  vi.stubGlobal("fetch", (input: string, init: RequestInit) =>
    billing.handler(new Request(input, init)),
  );
  try {
    await billing.syncCatalog();
    await expect(sdk.customerPortal({})).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(await billing.getCustomer(customer)).toMatchObject({
      email: "org@example.org",
      subscriptions: [{ planId: free.id }],
    });
    await billing.report({ customerId, featureId: "credits", amount: 4 });
    first = false;
    const result = await sdk.customerPortal({ returnUrl: "/return" });
    expect(result).toEqual({ url });
    expect(calls).toEqual(["/v1/customers", sessions, sessions, sessions]);
    expect(destinations).toEqual([returnUrlBase, returnUrlBase, `${origin}/return`]);
    expect(keys.every(Boolean)).toBe(true);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);
    expect(await billing.getCustomer(customer)).toMatchObject({
      name: "Updated",
      email: "org@example.org",
    });
    expect(await billing.check({ customerId, featureId: "credits", required: 7 })).toEqual({
      allowed: false,
      balance: { remaining: 6n },
    });
  } finally {
    vi.unstubAllGlobals();
    await billing.close();
  }
});

// @lat: [[customerLifecycle#Provider association]]
it("never opens for a competing unaccepted Stripe Customer", async () => {
  const started = gate();
  const release = gate();
  const targets: (string | null)[] = [];
  let creates = 0;
  const billing = createSynza({
    ...options(async (_, path, body) => {
      if (path === "/v1/customers") {
        if (++creates === 1) {
          started.resolve();
          await release.promise;
          return created(body, "cus_loser");
        }
        return created(body);
      }
      targets.push(body.get("customer"));
      return session(body);
    }),
    identify: () => customer,
  });
  try {
    const competing = billing.handler(request({}));
    await started.promise;
    expect((await billing.handler(request({}))).status).toBe(200);
    release.resolve();
    expect((await competing).status).toBe(409);
    expect(targets).toEqual(["cus_org"]);
  } finally {
    release.resolve();
    await billing.close();
  }
});

// @lat: [[customer#Identify HTTP requests]]
it("rejects a replacement Customer after setup notification", async () => {
  const remote = vi.fn(() => Response.json({}));
  let replaced = false;
  const billing = createSynza({
    ...options(remote),
    plans: [free],
    identify: () => customer,
    on: {
      "customer.updated": async () => {
        if (replaced) return;
        replaced = true;
        await billing.deleteCustomer(customer);
        await billing.upsertCustomer(customer);
      },
    },
  });
  try {
    await billing.syncCatalog();
    expect((await billing.handler(request({}))).status).toBe(409);
    expect(remote).not.toHaveBeenCalled();
  } finally {
    await billing.close();
  }
});

// @lat: [[stripe#Billing portal]]
it.effect("distinguishes refusal, unusable session evidence and interruption", () =>
  Effect.gen(function* () {
    const started = gate();
    const release = gate();
    let response: object | undefined;
    const billing = yield* createEffect(
      options((_, path, body) => {
        if (path === "/v1/customers") return created(body);
        if (!response) {
          started.resolve();
          return release.promise.then(() => session(body));
        }
        return "error" in response
          ? Response.json(response, { status: 400 })
          : session(body, response);
      }),
    );
    yield* billing.upsertCustomer(customer);
    const open = billing.customerPortal({ customerId });
    response = { error: { type: "invalid_request_error", message: "refused" } };
    assert.strictEqual((yield* Effect.flip(open)).code, "SERVICE_UNAVAILABLE");
    for (const invalid of [
      { customer: "cus_other" },
      { return_url: origin },
      { url: "javascript:void(0)" },
    ]) {
      response = invalid;
      assert.strictEqual((yield* Effect.flip(open)).code, "OUTCOME_UNKNOWN");
    }
    response = undefined;
    const fiber = yield* Effect.forkChild(open);
    yield* Effect.promise(() => started.promise);
    yield* Fiber.interrupt(fiber);
    release.resolve();
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(fiber)));
    response = {};
    assert.deepStrictEqual(yield* open, { url });
  }),
);
