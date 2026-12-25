import { expect, expectTypeOf, it, vi } from "vitest";

import { createSynza, SynzaError } from "synza";
import { createSynzaClient } from "synza/client";

import { accepted, checkout, origin, plus, simulateReplacement } from "../api/checkout.ts";
import { simulateSchedule } from "../api/schedule.ts";

const customer = { id: "org" };
const paid = { planId: "go" } as const;
const selection = { customerId: customer.id, ...paid, intervalCount: 3 };

// @lat: [[authorization#Host boundary]]
it.each(["End", "Change"])(
  "requires withdrawal permission for the same Customer before replacing Schedule %s",
  async (intent) => {
    const f = checkout();
    const { remote, boundary } = simulateSchedule(f);
    if (intent === "Change") f.item.price.id = "price_plus";
    const actions: string[] = [];
    let allow = false;
    const billing = createSynza({
      ...f.options,
      plans: [...f.options.plans, plus],
      storage: { type: "memory" },
      identify: ({ action, input }) => {
        if (!("planId" in input)) throw new SynzaError("FORBIDDEN");
        actions.push(`${action}:${input.planId}`);
        return action === "resume" && !allow ? { id: "other" } : customer;
      },
    });
    const sdk = createSynzaClient<typeof billing>({ baseURL: `${origin}/synza` });
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      billing.handler(new Request(url, init)),
    );
    const annual = () => sdk.subscribe({ planId: "plus", interval: "year" });
    try {
      await billing.syncCatalog();
      await billing.upsertCustomer(customer);
      if (intent === "Change") {
        await billing.subscribe({ ...selection, planId: "plus", interval: "month" });
        await annual();
        const before = (await billing.getCustomer(customer))?.subscriptions;
        expect(before).toContainEqual(
          expect.objectContaining({ planId: "plus", phase: "scheduled", interval: "year" }),
        );
        f.calls.length = 0;
        await expect(sdk.subscribe({ ...paid, intervalCount: 3 })).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
        expect(actions).toEqual(["subscribe:plus", "subscribe:go", "resume:plus"]);
        expect(f.calls).toEqual([]);
        expect((await billing.getCustomer(customer))?.subscriptions).toEqual(before);
        return;
      }
      await billing.subscribe(selection);
      await annual();
      await billing.cancel({ customerId: customer.id, ...paid });
      f.calls.length = 0;
      await expect(annual()).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(f.calls).toEqual([]);
      expect(remote.cancel_at).toBe(boundary);
      allow = true;
      expect(await annual()).toMatchObject({ status: "scheduled" });
      expect(actions).toEqual([
        "subscribe:plus",
        "subscribe:plus",
        "resume:go",
        "subscribe:plus",
        "resume:go",
      ]);
      expect(f.calls.filter((call) => call.startsWith("POST"))).toEqual([
        "POST /v1/subscription_schedules/sub_sched_one",
      ]);
      expect(remote.cancel_at).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      await billing.close();
    }
  },
);

// @lat: [[subscription#Subscription command decisions]]
it("requires explicit Resume before attaching a Schedule to a canceling Subscription", async () => {
  const f = checkout();
  f.item.current_period_end = 2100000000;
  Object.assign(f.subscription, { schedule: null, pending_update: null });
  const billing = createSynza({
    ...f.options,
    plans: [...f.options.plans, plus],
    storage: { type: "memory" },
  });
  const annual = { customerId: "org", planId: "plus", interval: "year" } as const;
  try {
    await billing.syncCatalog();
    await billing.upsertCustomer(customer);
    await billing.subscribe(selection);
    await billing.cancel({ customerId: "org", ...paid });
    f.calls.length = 0;
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.calls).toEqual([]);
    expect(f.subscription.cancel_at_period_end).toBe(true);
    await billing.resume({ customerId: "org", ...paid });
    f.state.schedule = async () => Response.json({});
    f.calls.length = 0;
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(f.calls.filter((c) => c.startsWith("POST"))).toEqual([
      "POST /v1/subscription_schedules",
    ]);
    expect((await billing.getCustomer(customer))?.subscriptions).toMatchObject([
      { planId: "go", cancellationScheduledFor: null },
    ]);
  } finally {
    await billing.close();
  }
});

// @lat: [[authorization#Host boundary]]
it("reauthorizes the upgrade, requires explicit Resume and continues only its payment", async () => {
  const fixture = checkout();
  fixture.item.current_period_end = 2100000000;
  const { apply } = simulateReplacement(fixture);
  let allowed = false;
  const actions: string[] = [];
  const billing = createSynza({
    ...fixture.options,
    plans: [...fixture.options.plans, plus],
    storage: { type: "memory" },
    identify: ({ action, input }) => {
      if (!("planId" in input)) throw new SynzaError("FORBIDDEN");
      actions.push(`${action}:${input.planId}`);
      if (!allowed) throw new SynzaError("FORBIDDEN");
      return customer;
    },
  });
  const sdk = createSynzaClient<typeof billing>({ baseURL: `${origin}/synza` });
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    billing.handler(new Request(url, init)),
  );
  const upgrade = () => sdk.subscribe({ planId: "plus", interval: "month", intervalCount: 3 });
  try {
    await billing.syncCatalog();
    await billing.upsertCustomer(customer);
    await billing.subscribe(selection);
    await billing.cancel({ customerId: customer.id, ...paid });
    fixture.calls.length = 0;
    await expect(upgrade()).rejects.toMatchObject({ code: "FORBIDDEN" });
    allowed = true;
    await expect(upgrade()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(fixture.calls).toEqual([]);
    expect(actions).toEqual(["subscribe:plus", "subscribe:plus"]);
    expect(await sdk.resume(paid)).toEqual({ status: "accepted" });
    fixture.calls.length = 0;
    expect(await upgrade()).toMatchObject({
      status: "interaction_required",
      requiredAction: { type: "use_stripe_sdk" },
    });
    allowed = false;
    const before = [...fixture.calls];
    await expect(upgrade()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(fixture.calls).toEqual(before);
    allowed = true;
    apply();
    expect(await upgrade()).toEqual(accepted);
    expect(fixture.calls.filter((call) => call.startsWith("POST"))).toEqual([
      "POST /v1/subscriptions/sub_one",
    ]);
  } finally {
    vi.unstubAllGlobals();
    await billing.close();
  }
});

// @lat: [[customer#Identify HTTP requests]]
it.each(["cancel", "resume"] as const)("requires an existing Customer for %s", async (action) => {
  const { options, calls } = checkout();
  const identify = vi.fn(() => ({ ...customer, name: "Updated" }));
  const billing = createSynza({ ...options, storage: { type: "memory" }, identify });
  const send = (body: object) =>
    billing.handler(
      new Request(`${origin}/synza/api/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  try {
    await billing.syncCatalog();
    calls.length = 0;
    expect((await send({ ...paid, interval: "month" })).status).toBe(400);
    expect(identify).not.toHaveBeenCalled();
    expect((await send(paid)).status).toBe(404);
    expect(await billing.getCustomer(customer)).toBeNull();
    expect(calls).toEqual([]);
    await billing.upsertCustomer({ ...customer, email: "owner@example.org" });
    expect((await send(paid)).status).toBe(404);
    expect(await billing.getCustomer(customer)).toMatchObject({
      name: "Updated",
      email: "owner@example.org",
    });
    await expect(
      billing[action]({ customerId: customer.id, planId: "retired" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(identify).toHaveBeenCalledTimes(2);
  } finally {
    await billing.close();
  }
});

// @lat: [[billingApi#Customer resolution]]
function setup() {
  const { options, calls, item } = checkout();
  item.current_period_end = 2100000000;
  const actions: string[] = [];
  const policy = { permission: "deny" };
  const billing = createSynza({
    ...options,
    storage: { type: "memory" },
    identify: ({ action, input }) => {
      if (!("planId" in input)) throw new SynzaError("FORBIDDEN");
      actions.push(`${action}:${input.planId}`);
      if (action === "subscribe") return { ...customer, name: "First" };
      if (policy.permission === "deny") throw new SynzaError("FORBIDDEN");
      if (policy.permission === "other") return { id: "other" };
      return { ...customer, name: "Second" };
    },
  });
  const sdk = createSynzaClient<typeof billing>({ baseURL: `${origin}/synza` });
  expectTypeOf(sdk.cancel).parameter(0).toEqualTypeOf<{ readonly planId: "free" | "go" }>();
  expectTypeOf(sdk.resume).parameter(0).toEqualTypeOf<{ readonly planId: "free" | "go" }>();
  expectTypeOf(sdk.cancel).returns.resolves.toEqualTypeOf<{ readonly status: "scheduled" }>();
  expectTypeOf(billing.resume).returns.resolves.toEqualTypeOf<{ readonly status: "accepted" }>();
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    billing.handler(new Request(url, init)),
  );
  return { billing, sdk, calls, actions, policy };
}

// @lat: [[billingApi#Customer resolution]]
it("authorizes Cancel and Resume independently", async () => {
  const { billing, sdk, calls, actions, policy } = setup();
  try {
    await billing.syncCatalog();
    await billing.upsertCustomer(customer);
    expect(await billing.subscribe(selection)).toEqual(accepted);
    calls.length = 0;
    await expect(sdk.cancel(paid)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(sdk.resume(paid)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(actions.splice(0)).toEqual(["cancel:go", "resume:go"]);
    expect(calls).toEqual([]);
    policy.permission = "allow";
    expect(await sdk.cancel(paid)).toEqual({ status: "scheduled" });
    expect(await sdk.resume(paid)).toEqual({ status: "accepted" });
    expect(actions).toEqual(["cancel:go", "resume:go"]);
  } finally {
    vi.unstubAllGlobals();
    await billing.close();
  }
});

// @lat: [[billingApi#Customer resolution]]
it("authorizes the assigned paid Plan and retains only the first profile", async () => {
  const { billing, sdk, calls, actions, policy } = setup();
  try {
    await billing.syncCatalog();
    await billing.upsertCustomer(customer);
    expect(await billing.subscribe(selection)).toEqual(accepted);
    calls.length = 0;
    const free = { planId: "free" } as const;
    for (const permission of ["deny", "other"]) {
      policy.permission = permission;
      await expect(sdk.subscribe(free)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(actions.splice(0)).toEqual(["subscribe:free", "cancel:go"]);
      expect(await billing.getCustomer(customer)).toMatchObject({
        name: "First",
        subscriptions: [{ planId: "go", cancellationScheduledFor: null }],
      });
    }
    expect(calls.filter((call) => call.startsWith("POST /v1/subscriptions"))).toEqual([]);
    policy.permission = "allow";
    expect(await sdk.subscribe(free)).toEqual({ status: "scheduled", paymentUrl: null });
    expect((await billing.getCustomer(customer))?.name).toBe("First");
    expect(actions).toEqual(["subscribe:free", "cancel:go"]);
  } finally {
    vi.unstubAllGlobals();
    await billing.close();
  }
});
