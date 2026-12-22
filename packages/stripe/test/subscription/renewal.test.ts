import { expect, it } from "@effect/vitest";
import { Effect, Latch } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory } from "jazz-tools/backend";
import type Stripe from "stripe";

import { createSynza, SynzaError } from "synza";
import { createSynza as scoped } from "synza/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { checkout, origin, usage } from "./fixture.ts";

const paid = { customerId: "org", planId: "go" } as const;
const start = { ...paid, intervalCount: 3 };
const free = { ...paid, planId: "free" } as const;
const scheduled = { status: "scheduled" };
const accepted = { status: "accepted" };
const freeScheduled = { ...scheduled, paymentUrl: null };
const end = 4100000000;

// @lat: [[authorization#Host boundary]]
it("does not attach Free to an End established during cancellation approval", async () => {
  const { options, item, calls } = checkout();
  item.current_period_end = end;
  const billing = createSynza({
    ...options,
    storage: { type: "memory" },
    identify: async ({ action }) => {
      if (action === "cancel") {
        await billing.cancel(paid);
        calls.length = 0;
      }
      return { id: "org", name: "Stale" };
    },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org", name: "Original" });
    await billing.subscribe(start);
    const response = await billing.handler(
      new Request(`${origin}/synza/api/subscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId: "free" }),
      }),
    );
    expect(response.status).toBe(409);
    expect(calls).toEqual([]);
    expect(await billing.getCustomer({ id: "org" })).toMatchObject({
      name: "Stale",
      subscriptions: [{ planId: "go", cancellationScheduledFor: new Date(end * 1000) }],
    });
  } finally {
    await billing.close();
  }
});

// @lat: [[subscription#Subscription command decisions]]
it("rejects missing and Free agreements and extra fields without contacting Stripe", async () => {
  const { options, calls } = checkout();
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    calls.length = 0;
    for (const command of [billing.cancel, billing.resume]) {
      await expect(command(paid)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(command(free)).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(command(start)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(calls).toEqual([]);
  } finally {
    await billing.close();
  }
});

// @lat: [[authorization#Host boundary]]
it("cannot transfer an HTTP cancellation approval to a new source or Customer", async () => {
  const { options, calls, subscription, event } = checkout();
  let mismatch = true;
  const billing = createSynza({
    ...options,
    storage: { type: "memory" },
    identify: async ({ action }) => {
      if (action === "cancel") {
        if (mismatch) return { id: "different" };
        subscription.status = "canceled";
        await billing.handler(event("customer.subscription.deleted", subscription));
      }
      return { id: "org", name: "Denied" };
    },
  });
  const send = () =>
    billing.handler(
      new Request(`${origin}/synza/api/subscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId: "free" }),
      }),
    );
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org", name: "Old" });
    await billing.subscribe(start);
    calls.length = 0;
    expect((await send()).status).toBe(403);
    expect(calls).toEqual([]);
    expect(await billing.getCustomer({ id: "different" })).toBeNull();
    expect((await billing.getCustomer({ id: "org" }))?.name).toBe("Denied");
    mismatch = false;
    expect((await send()).status).toBe(409);
    expect((await billing.getCustomer({ id: "org" }))?.name).toBe("Denied");
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
  } finally {
    await billing.close();
  }
});

// @lat: [[authorization#Host boundary]]
it("requires cancellation authority on the paid source and keeps the selection profile", async () => {
  const { options, item, calls } = checkout();
  item.current_period_end = end;
  let permit = false;
  const billing = createSynza({
    ...options,
    storage: { type: "memory" },
    identify: ({ action, input }) => {
      if (action === "cancel") {
        if (!permit || input.planId !== "go") throw new SynzaError("FORBIDDEN");
        return { id: "org", name: "Ignored" };
      }
      return { id: "org", name: action === "resume" ? "Resumed" : "Selected" };
    },
  });
  const send = (action: string, planId: string) =>
    billing.handler(
      new Request(`${origin}/synza/api/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planId }),
      }),
    );
  try {
    expect((await send("resume", "go")).status).toBe(404);
    permit = true;
    expect((await send("cancel", "go")).status).toBe(404);
    permit = false;
    expect(calls).toEqual([]);
    expect(await billing.getCustomer({ id: "org" })).toBeNull();
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org", name: "Old", email: "a@example.com" });
    await billing.subscribe(start);
    calls.length = 0;
    expect((await send("subscribe", "free")).status).toBe(403);
    // @lat: [[customer#Identify HTTP requests]]
    expect(await billing.getCustomer({ id: "org" })).toMatchObject({
      name: "Selected",
      email: "a@example.com",
      subscriptions: [{ planId: "go", cancellationScheduledFor: null }],
    });
    expect(calls).toEqual([]);
    permit = true;
    expect(await (await send("subscribe", "free")).json()).toEqual(freeScheduled);
    expect((await billing.getCustomer({ id: "org" }))?.name).toBe("Selected");
    // @lat: [[customer#Identify HTTP requests]]
    expect(await (await send("resume", "go")).json()).toEqual({ status: "accepted" });
    expect(await billing.getCustomer({ id: "org" })).toMatchObject({
      name: "Resumed",
      email: "a@example.com",
    });
    expect(await (await send("cancel", "go")).json()).toEqual({ status: "scheduled" });
    expect(await billing.getCustomer({ id: "org" })).toMatchObject({
      name: "Ignored",
      email: "a@example.com",
    });
  } finally {
    await billing.close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it("schedules once, attaches Free without moving End and resumes the same balance", async () => {
  const { options, item, calls, subscription } = checkout();
  item.current_period_end = end;
  const jazz = createJazz({ app, permissions, store: memory() });
  const notices: string[] = [];
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
    on: {
      "customer.updated": ({ payload }) => {
        notices.push(payload.customerId);
      },
    },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(start);
    await billing.report(usage);
    const grants = await jazz.db.all(app.synza_entitlement);
    const activity = await jazz.db.all(app.synza_activity_log);
    notices.length = calls.length = 0;
    expect(await billing.cancel(paid)).toEqual(scheduled);
    expect(subscription.cancel_at_period_end).toBe(true);
    expect(subscription.cancel_at).toBe(end);
    calls.length = 0;
    expect(await billing.subscribe(free)).toEqual(freeScheduled);
    expect(await billing.subscribe(free)).toEqual(freeScheduled);
    expect(await billing.cancel(paid)).toEqual(scheduled);
    await expect(billing.subscribe(start)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls.some((call) => call.startsWith("POST"))).toBe(false);
    const cutoff = new Date(end * 1000);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ planId: "go", cancellationScheduledFor: cutoff }),
        expect.objectContaining({ planId: "free", phase: "scheduled", scheduledFor: cutoff }),
      ]),
    );
    expect(await billing.resume(paid)).toEqual(accepted);
    expect(subscription.cancel_at_period_end).toBe(false);
    expect(subscription.cancel_at).toBeNull();
    expect(await billing.resume(paid)).toEqual(accepted);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "go", cancellationScheduledFor: null },
    ]);
    expect(await jazz.db.all(app.synza_entitlement)).toEqual(grants);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(
      (await jazz.db.all(app.synza_activity_log))
        .filter((row) => !activity.some((old) => old.id === row.id))
        .map((row) => row.kind)
        .sort(),
    ).toEqual([
      "subscription.change_scheduled",
      "subscription.end_scheduled",
      "subscription.intent_cleared",
    ]);
    expect(notices).toEqual(["org", "org", "org"]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it.each(["cancel", "select"] as const)(
  "uses a non-default Free Plan only on explicit selection (%s)",
  async (action) => {
    const { options, item, subscription, event } = checkout();
    item.current_period_end = end;
    const [base, go] = options.plans;
    const billing = createSynza({
      ...options,
      plans: [{ ...base, default: false }, go],
      storage: { type: "memory" },
    });
    try {
      await billing.publishCatalog({ approve: () => true });
      await billing.upsertCustomer({ id: "org" });
      await billing.subscribe(start);
      if (action === "cancel") expect(await billing.cancel(paid)).toEqual(scheduled);
      else expect(await billing.subscribe(free)).toEqual(freeScheduled);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
      subscription.status = "canceled";
      expect(
        (await billing.handler(event("customer.subscription.deleted", subscription))).status,
      ).toBe(204);
      expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject(
        action === "cancel" ? [] : [{ planId: "free", phase: "assigned" }],
      );
      expect((await billing.check(usage)).balance).toEqual(
        action === "cancel" ? null : { remaining: 10n },
      );
    } finally {
      await billing.close();
    }
  },
);

// @lat: [[stripe#Subscription operations]]
it.each(["cancel", "resume"] as const)(
  "checks external changes before confirming %s",
  async (action) => {
    const { options, item, subscription } = checkout();
    item.current_period_end = end;
    const billing = createSynza({ ...options, storage: { type: "memory" } });
    try {
      await billing.publishCatalog({ approve: () => true });
      await billing.upsertCustomer({ id: "org" });
      await billing.subscribe(start);
      if (action === "cancel") await billing.cancel(paid);
      subscription.cancel_at_period_end = false;
      subscription.cancel_at = action === "resume" ? end : null;
      expect(await billing[action](paid)).toEqual(action === "cancel" ? scheduled : accepted);
      expect(subscription.cancel_at).toBe(action === "cancel" ? end : null);
    } finally {
      await billing.close();
    }
  },
);

// @lat: [[subscription#Cancel and move to Free]]
it.effect("rejects a new Free selection at cutoff and restores paid access on Resume", () =>
  Effect.gen(function* () {
    const { options, subscription, state } = checkout();
    subscription.cancel_at = 100;
    const billing = yield* scoped({ ...options, storage: { type: "memory" } });
    yield* billing.publishCatalog({ approve: () => true });
    yield* billing.upsertCustomer({ id: "org" });
    yield* billing.subscribe(start);
    yield* TestClock.adjust("100 seconds");
    expect((yield* Effect.flip(billing.subscribe(free))).code).toBe("CONFLICT");
    expect((yield* billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "go", cancellationScheduledFor: new Date(100000) },
    ]);
    expect((yield* billing.check(usage)).allowed).toBe(false);
    expect(yield* billing.resume(paid)).toEqual(accepted);
    expect(state.request.get("cancel_at")).toBe("");
    expect((yield* billing.check(usage)).balance).toEqual({ remaining: 100n });
    expect(yield* billing.cancel(paid)).toEqual(scheduled);
  }),
);

// @lat: [[stripe#Remote execution and local acceptance]]
it.effect("uses distinct keys for completed intentions at the same clock reading", () =>
  Effect.gen(function* () {
    const { options, client, item } = checkout();
    item.current_period_end = end;
    const billing = yield* scoped({ ...options, storage: { type: "memory" } });
    yield* billing.publishCatalog({ approve: () => true });
    yield* billing.upsertCustomer({ id: "org" });
    yield* billing.subscribe(start);
    const keys: string[] = [];
    client.on("request", (request: Stripe.RequestEvent) => {
      if (request.method === "POST") keys.push(request.idempotency_key ?? "");
    });
    expect(yield* billing.cancel(paid)).toEqual(scheduled);
    expect(yield* billing.resume(paid)).toEqual(accepted);
    expect(yield* billing.cancel(paid)).toEqual(scheduled);
    expect(keys).toHaveLength(3);
    expect(keys).not.toContain("");
    expect(new Set(keys).size).toBe(3);
  }),
);

// @lat: [[stripe#Remote execution and local acceptance]]
it("continues only the authorized End with its original key and verifies replay against current facts", async () => {
  const { options, client, state, item, subscription } = checkout();
  item.current_period_end = end;
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  const keys: string[] = [];
  client.on("request", (request: Stripe.RequestEvent) => {
    if (request.method === "POST" && request.path === "/v1/subscriptions/sub_one")
      keys.push(request.idempotency_key ?? "");
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(start);
    state.update = async () => Response.json({ object: "subscription" });
    await expect(billing.subscribe(free)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    await expect(billing.resume(paid)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    state.update = async () => {
      subscription.cancel_at = end + 100;
      return Response.json(
        { ...subscription, cancel_at: end },
        { headers: { "Idempotent-Replayed": "true" } },
      );
    };
    expect(await billing.subscribe(free)).toEqual(freeScheduled);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toContainEqual(
      expect.objectContaining({ planId: "free", scheduledFor: new Date((end + 100) * 1000) }),
    );
  } finally {
    await billing.close();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("accepts webhook evidence of a lost response but not an unrelated update as execution proof", async () => {
  const { options, state, item, subscription, event, client } = checkout();
  item.current_period_end = end;
  let key: string | undefined;
  client.on("request", (request: Stripe.RequestEvent) => {
    if (request.method === "POST") key = request.idempotency_key;
  });
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(start);
    const update = state.update;
    state.update = async () => Response.json({ object: "subscription" });
    await expect(billing.subscribe(free)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    subscription.cancel_at_period_end = true;
    const send = (id: string, requestKey?: string) =>
      billing.handler(event("customer.subscription.updated", subscription, id, requestKey));
    expect((await send("evt_external", "other")).status).toBe(204);
    expect(await billing.subscribe(free)).toEqual(freeScheduled);
    await expect(billing.resume(paid)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await send("evt_response", key)).status).toBe(204);
    state.update = update;
    expect(await billing.resume(paid)).toEqual(accepted);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "go", cancellationScheduledFor: null },
    ]);
  } finally {
    await billing.close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it("closes a definitively refused fallback and preserves verified restrictions", async () => {
  const { options, state, subscription } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(start);
    subscription.status = "unpaid";
    state.update = async () =>
      Response.json(
        { error: { type: "invalid_request_error", code: "resource_missing", param: "id" } },
        { status: 400 },
      );
    await expect(billing.subscribe(free)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(
      await jazz.db.all(
        app.synza_subscription.where({
          sourceAssignmentId: subscription.metadata.synza_subscription_id,
        }),
      ),
    ).toMatchObject([{ phase: "closed" }]);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(await billing.resume(paid)).toEqual(accepted);
    expect((await billing.check(usage)).allowed).toBe(false);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it.effect("never resends an expired request or assumes it cannot arrive", () =>
  Effect.gen(function* () {
    const { options, state, calls, subscription } = checkout();
    const billing = yield* scoped({ ...options, storage: { type: "memory" } });
    yield* billing.publishCatalog({ approve: () => true });
    yield* billing.upsertCustomer({ id: "org" });
    yield* billing.subscribe(start);
    state.update = async () => Response.json({ object: "subscription" });
    expect((yield* Effect.flip(billing.cancel(paid))).code).toBe("OUTCOME_UNKNOWN");
    yield* TestClock.adjust("24 hours");
    subscription.status = "unpaid";
    expect((yield* Effect.flip(billing.cancel(paid))).code).toBe("OUTCOME_UNKNOWN");
    expect((yield* billing.check(usage)).allowed).toBe(false);
    expect((yield* Effect.flip(billing.resume(paid))).code).toBe("OUTCOME_UNKNOWN");
    expect(calls.filter((call) => call === "POST /v1/subscriptions/sub_one")).toHaveLength(1);
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("reconciles a withdrawn fallback without reviving it or losing the original execution", async () => {
  const { options, subscription, state, event, calls, client } = checkout();
  let key: string | undefined;
  client.on("request", (request: Stripe.RequestEvent) => {
    if (request.method === "POST") key = request.idempotency_key;
  });
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(start);
    state.update = async () => Response.json({ object: "subscription" });
    await expect(billing.subscribe(free)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    const targets = app.synza_subscription.where({
      sourceAssignmentId: subscription.metadata.synza_subscription_id,
    });
    const [original] = await jazz.db.all(targets);
    expect(original.phase).toBe("pending");
    expect(key).toBeTruthy();
    const send = (id: string, request?: string) =>
      billing.handler(event("customer.subscription.updated", subscription, id, request));
    subscription.cancel_at = end;
    expect((await send("evt_end")).status).toBe(204);
    subscription.cancel_at = null;
    expect((await send("evt_clear")).status).toBe(204);
    calls.length = 0;
    await expect(billing.resume(paid)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    subscription.cancel_at = end + 50;
    expect(await billing.cancel(paid)).toEqual(scheduled);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toHaveLength(1);
    expect(await billing.subscribe(free)).toEqual(freeScheduled);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toContainEqual(
      expect.objectContaining({ planId: "free", scheduledFor: new Date((end + 50) * 1000) }),
    );
    expect(calls.some((call) => call.startsWith("POST"))).toBe(false);
    const [replacement] = await jazz.db.all(targets.where({ phase: "scheduled" }));
    expect(replacement.id).not.toBe(original.id);
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      { pendingMutation: key },
    ]);
    expect((await send("evt_done", key)).status).toBe(204);
    const selections = await jazz.db.all(targets);
    expect(selections).toHaveLength(2);
    expect(selections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: original.id, phase: "closed" }),
        expect.objectContaining({
          id: replacement.id,
          phase: "scheduled",
          boundaryAt: new Date((end + 50) * 1000),
        }),
      ]),
    );
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      { pendingMutation: null },
    ]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("reconciles a successful mutation after a competing observation without repeating the POST", async () => {
  const { options, state, item, subscription, event, calls } = checkout();
  item.current_period_end = end;
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(start);
    const update = state.update;
    state.update = async (body) => {
      const response = await update(body);
      subscription.cancel_at = end + 50;
      expect(
        (await billing.handler(event("customer.subscription.updated", subscription))).status,
      ).toBe(204);
      return response;
    };
    expect(await billing.subscribe(free)).toEqual(freeScheduled);
    expect(calls.filter((call) => call === "POST /v1/subscriptions/sub_one")).toHaveLength(1);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toContainEqual(
      expect.objectContaining({ planId: "free", scheduledFor: new Date((end + 50) * 1000) }),
    );
    state.update = update;
    // The transport leaves the independent explicit cutoff in place.
    await expect(billing.resume(paid)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(state.request.get("cancel_at_period_end")).toBe("false");
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toContainEqual(
      expect.objectContaining({ planId: "free", scheduledFor: new Date((end + 50) * 1000) }),
    );
    expect(await billing.resume(paid)).toEqual(accepted);
  } finally {
    await billing.close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it.each([
  ["late success", true],
  ["late refusal", true],
  ["late success", false],
  ["late refusal", false],
] as const)(
  "closes unconfirmed Free at termination before %s (default: %s)",
  async (scenario, automatic) => {
    const { options, state, subscription, event, item } = checkout();
    item.current_period_end = end;
    const jazz = createJazz({ app, permissions, store: memory() });
    const [base, go] = options.plans;
    const billing = createSynza({
      ...options,
      plans: [{ ...base, default: automatic }, go],
      storage: { type: "host", load: () => ({ jazz, app }) },
    });
    try {
      await billing.publishCatalog({ approve: () => true });
      await billing.upsertCustomer({ id: "org" });
      await billing.subscribe(start);
      const activity = await jazz.db.all(app.synza_activity_log);
      const entered = Latch.makeUnsafe();
      const release = Latch.makeUnsafe();
      state.update = async () => {
        const response = Response.json({ ...subscription, cancel_at_period_end: true });
        entered.openUnsafe();
        await Effect.runPromise(release.await);
        return scenario === "late success"
          ? response
          : Response.json(
              { error: { type: "invalid_request_error", code: "resource_missing", param: "id" } },
              { status: 400 },
            );
      };
      const selection = billing.subscribe(free);
      await Promise.race([
        Effect.runPromise(entered.await),
        selection.then(() => {
          throw Error("No update");
        }),
      ]);
      try {
        const [target] = await jazz.db.all(app.synza_subscription.where({ phase: "pending" }));
        expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
          { planId: "go" },
        ]);
        await expect(billing.resume(paid)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
        subscription.status = "canceled";
        const deliver = () => billing.handler(event("customer.subscription.deleted", subscription));
        expect((await deliver()).status).toBe(204);
        expect(await jazz.db.all(app.synza_subscription.where({ id: target.id }))).toMatchObject([
          { phase: "closed", activatedAt: null },
        ]);
        if (automatic) expect((await billing.report(usage)).success).toBe(true);
        release.openUnsafe();
        await expect(selection).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
        expect((await deliver()).status).toBe(204);
        expect(await jazz.db.all(app.synza_subscription.where({ id: target.id }))).toMatchObject([
          { phase: "closed", activatedAt: null },
        ]);
        expect((await billing.check(usage)).balance).toEqual(automatic ? { remaining: 9n } : null);
        expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject(
          automatic ? [{ planId: "free", phase: "assigned" }] : [],
        );
        expect(
          (await jazz.db.all(app.synza_activity_log))
            .filter((row) => !activity.some((old) => old.id === row.id))
            .map((row) => row.kind)
            .sort(),
        ).toEqual(
          automatic ? ["subscription.activated", "subscription.ended"] : ["subscription.ended"],
        );
      } finally {
        release.openUnsafe();
        await Promise.allSettled([selection]);
      }
    } finally {
      await billing.close();
      await jazz.close();
    }
  },
);
