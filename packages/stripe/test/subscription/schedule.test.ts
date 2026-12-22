import { assert, expect, it } from "@effect/vitest";
import { Effect, Latch } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory } from "jazz-tools/backend";
import type Stripe from "stripe";
import { vi, afterEach } from "vitest";

import { createSynza } from "synza";
import { plan } from "synza/catalog";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { publishCatalog } from "../../../synza/src/catalog/publication.ts";
import { prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { report, check } from "../../../synza/src/entitlement/usage.ts";
import { subscribe } from "../../../synza/src/subscription/subscribe.ts";
import { saveCustomer } from "../../../synza/test/customer/save.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import {
  accepted,
  checkout,
  usage,
  go,
  plus,
  setupPlanChange,
  simulateReplacement,
  authorityContext,
  origin,
} from "./fixture.ts";

const source = { customerId: "org", planId: "go" };
const annual = { customerId: "org", planId: "plus", interval: "year" } as const;
const quarterly = { ...annual, interval: "month", intervalCount: 3 } as const;
const canceled = { status: "scheduled" };
const resumed = { status: "accepted" };
const scheduled = { status: "scheduled", paymentUrl: null } as const;
const boundary = 2000000000;
const get = "GET /v1/subscriptions/sub_one";
const migrate = "POST /v1/subscription_schedules";
const update = migrate + "/sub_sched_one";
const release = update + "/release";
afterEach(() => vi.useRealTimers());

function expectVerifiedWrites(calls: string[], ...writes: string[]) {
  expect(calls.filter((call) => !call.startsWith("GET "))).toEqual(writes);
  const lastWrite = writes.at(-1);
  expect(calls.lastIndexOf(get)).toBeGreaterThan(lastWrite ? calls.lastIndexOf(lastWrite) : -1);
}

async function setup(
  start: {
    customerId: string;
    planId: string;
    interval?: "month" | "year";
    intervalCount?: number;
  } = { ...source, intervalCount: 3 },
  offer = plus,
) {
  vi.setSystemTime((boundary - 600) * 1000);
  const fixture = await setupPlanChange(offer);
  const { billing, item, calls, notices } = fixture;
  item.current_period_start = boundary - 7776000;
  item.current_period_end = boundary;
  item.price.id =
    start.planId === "go" ? "price_go" : start.interval === "year" ? "price_annual" : "price_plus";
  await billing.subscribe(start);
  await billing.report(usage);
  calls.length = notices.length = 0;
  return { ...fixture, ...simulateSchedule(fixture) };
}

function simulateSchedule(
  { subscription: sub, item, state }: ReturnType<typeof checkout>,
  scheduleId = "sub_sched_one",
) {
  const boundary = item.current_period_end;
  const original = sub.metadata.synza_subscription_id;
  const phase = {
    start_date: item.current_period_start,
    end_date: boundary,
    items: [{ price: item.price.id, quantity: 1 }],
    metadata: { synza_subscription_id: original },
  };
  const schedule = {
    object: "subscription_schedule",
    id: scheduleId,
    customer: sub.customer,
    subscription: sub.id,
    status: "active",
    end_behavior: "release",
    current_phase: { start_date: phase.start_date, end_date: boundary },
    phases: [phase] as (typeof phase & {
      billing_cycle_anchor?: string | null;
      proration_behavior?: string | null;
      trial_end?: number | null;
    })[],
  };
  const remote = Object.assign(sub, {
    schedule: null as typeof schedule | null,
    billing_mode: { type: "flexible" },
  });
  const requests: URLSearchParams[] = [];
  state.schedule = async (path, body) => {
    requests.push(body);
    if (path.endsWith("/release")) {
      remote.schedule = null;
      remote.cancel_at = null;
      return Response.json({
        ...schedule,
        status: "released",
        subscription: null,
        released_subscription: sub.id,
      });
    }
    remote.schedule = schedule;
    if (body.get("end_behavior") === "release") {
      schedule.phases.push({
        start_date: boundary,
        end_date:
          boundary + (body.get("phases[1][duration][interval]") === "year" ? 31536000 : 7776000),
        items: [{ price: body.get("phases[1][items][0][price]")!, quantity: 1 }],
        metadata: {
          synza_subscription_id: body.get("phases[1][metadata][synza_subscription_id]")!,
        },
        billing_cycle_anchor: body.get("phases[1][billing_cycle_anchor]"),
        proration_behavior: body.get("phases[1][proration_behavior]"),
      });
    } else if (body.get("end_behavior") === "cancel") {
      schedule.end_behavior = "cancel";
      schedule.phases.splice(1);
      remote.cancel_at = phase.end_date;
    }
    return Response.json({ ...schedule, subscription: { ...remote, schedule: schedule.id } });
  };
  function apply(status = "active") {
    vi.setSystemTime((boundary + 1) * 1000);
    const target = schedule.phases[1]!;
    schedule.current_phase = { start_date: boundary, end_date: target.end_date };
    sub.metadata = target.metadata;
    sub.status = status;
    Object.assign(sub, { latest_invoice: { id: "in_draft", status: "draft" } });
    Object.assign(item, {
      id: "si_target",
      price: { id: target.items[0]!.price },
      current_period_start: boundary,
      current_period_end: target.end_date,
    });
  }
  return { original, remote, phase, schedule, requests, apply };
}

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.each(["equivalent", "different"] as const)(
  "rechecks a Start against a competing assignment (cycle: %s)",
  async (cycle) => {
    vi.setSystemTime((boundary - 600) * 1000);
    const fixture = checkout();
    const { options, item, calls, state } = fixture;
    const jazz = createJazz({ app, permissions, store: memory() });
    const billing = createSynza({
      ...options,
      plans: [...options.plans, plus],
      storage: { type: "host", load: () => ({ jazz, app }) },
    });
    try {
      await billing.publishCatalog({ approve: () => true });
      await billing.upsertCustomer({ id: "org" });
      item.current_period_start = boundary - 7776000;
      item.current_period_end = boundary;
      item.price.id = "price_plus";
      simulateSchedule(fixture);
      state.beforePreference = async () => {
        state.beforePreference = async () => {};
        expect(await billing.subscribe(quarterly)).toEqual(accepted);
      };
      if (cycle === "equivalent") expect(await billing.subscribe(quarterly)).toEqual(accepted);
      else await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
      expect(calls).not.toContain(migrate);
      expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
      expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
        { planId: "plus", interval: "month", intervalCount: 3, phase: "assigned" },
      ]);
    } finally {
      await billing.close();
      await jazz.close();
    }
  },
);

// @lat: [[subscription#Select the current Plan]]
it("ignores historical timing when reselecting a scheduled replacement after activation", async () => {
  const { billing, apply, calls, jazz, notices, close } = await setup();
  try {
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    apply();
    expect(await billing.subscribe(annual)).toEqual(accepted);
    await billing.report(usage);
    const activity = await jazz.db.all(app.synza_activity_log);
    calls.length = notices.length = 0;

    expect(await billing.subscribe(annual)).toEqual(accepted);
    for (const timing of ["immediate", "periodEnd"] as const) {
      const invalid = { ...annual, timing };
      await expect(billing.subscribe(invalid)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }

    expect(calls).toEqual([]);
    expect(notices).toEqual([]);
    expect(await jazz.db.all(app.synza_activity_log)).toEqual(activity);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
  } finally {
    await close();
  }
});

// @lat: [[authorization#Host boundary]]
it.each(["cycle", "Free occurrence"])(
  "rejects stale HTTP approval after a different %s on the same assignment",
  async (change) => {
    const { billing, jazz, options, original, calls, apply, close } = await setup(quarterly);
    const entered = Latch.makeUnsafe();
    const release = Latch.makeUnsafe();
    const browser = createSynza({
      ...options,
      plans: [...options.plans, plus],
      storage: { type: "host", load: () => ({ jazz, app }) },
      identify: async ({ action }) => {
        if (action === "cancel") {
          entered.openUnsafe();
          await Effect.runPromise(release.await);
          return { id: "org", name: "Ignored" };
        }
        return { id: "org", name: "Selected" };
      },
    });
    const free = { customerId: "org", planId: "free" };
    const selections = () => jazz.db.all(app.synza_subscription);
    const grants = () => jazz.db.all(app.synza_entitlement);
    const scheduledFree = () => jazz.db.all(app.synza_subscription.where({ phase: "scheduled" }));
    try {
      await billing.upsertCustomer({ id: "org", name: "Original" });
      if (change === "Free occurrence") expect(await billing.subscribe(free)).toEqual(scheduled);
      const [prior] = await scheduledFree();
      const response = browser.handler(
        new Request(`${origin}/synza/api/subscribe`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ planId: "free" }),
        }),
      );
      await Promise.race([
        Effect.runPromise(entered.await),
        response.then(() => {
          throw Error("Expected cancellation approval");
        }),
      ]);
      // @lat: [[customer#Identify HTTP requests]]
      expect((await billing.getCustomer({ id: "org" }))?.name).toBe("Selected");
      if (change === "cycle") {
        expect(await billing.subscribe(annual)).toEqual(scheduled);
        apply();
        expect(await billing.subscribe(annual)).toEqual(accepted);
      } else {
        expect(await billing.resume({ customerId: "org", planId: "plus" })).toEqual(resumed);
        expect(await billing.subscribe(free)).toEqual(scheduled);
        const [next] = await scheduledFree();
        expect(next.id).not.toBe(prior.id);
        expect(next.boundaryAt).toEqual(prior.boundaryAt);
      }
      const before = await selections();
      expect(before.find((row) => row.id === original)).toMatchObject({
        endedAt: null,
        billingInterval: change === "cycle" ? "year" : "month",
      });
      const balances = await grants();
      calls.length = 0;
      release.openUnsafe();
      expect((await response).status).toBe(409);
      expect(calls).toEqual([]);
      expect(await selections()).toEqual(before);
      expect(await grants()).toEqual(balances);
      expect((await billing.getCustomer({ id: "org" }))?.name).toBe("Selected");
    } finally {
      release.openUnsafe();
      await browser.close();
      await close();
    }
  },
);

// @lat: [[subscription#Change the billing cycle]]
it("requires a ready choice on the assigned version, even without a Group", async () => {
  const { group: _, ...ungrouped } = plus;
  const { billing, calls, jazz, close, options } = await setup(quarterly, ungrouped);
  const other = createSynza({
    ...options,
    plans: [
      plan({ id: "plus", prices: [{ interval: "month", amount: 10 }], includes: plus.includes }),
    ],
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await other.publishCatalog({ approve: () => true });
    const tx = jazz.db.beginSerializableTransaction();
    const [mapping] = await tx.all(app.synza_stripe_plan.where({ stripePriceId: "price_annual" }));
    tx.delete(app.synza_stripe_plan, mapping.id);
    await tx.commit().wait();
    calls.length = 0;
    await expect(other.subscribe({ ...annual, interval: "month" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(calls).toEqual([]);
    await billing.publishCatalog({ approve: () => true });
    calls.length = 0;
    expect(await other.subscribe(annual)).toEqual(scheduled);
    expect(calls).toEqual([get, migrate, update]);
  } finally {
    await other.close();
    await close();
  }
});

// @lat: [[subscription#Change the billing cycle]]
it.each(["resume", "cancel"] as const)("keeps the assigned cycle on %s", async (action) => {
  const { billing, jazz, close } = await setup(quarterly);
  try {
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expect(await billing[action]({ customerId: "org", planId: "plus" })).toEqual(
      action === "resume" ? resumed : canceled,
    );
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      {
        phase: "assigned",
        interval: "month",
        intervalCount: 3,
        cancellationScheduledFor: action === "resume" ? null : new Date(boundary * 1000),
      },
    ]);
    expect(
      await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.cycle_changed" })),
    ).toHaveLength(0);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Change the billing cycle]]
it("keeps the assignment and allowances across successive cycles and late evidence", async () => {
  const f = await setup(quarterly);
  const { billing, original, jazz, close, event, apply, schedule, remote } = f;
  const rows = () =>
    jazz.db.all(app.synza_subscription.where({ phase: "accepted", endedAt: null }));
  const allocations = () => jazz.db.all(app.synza_entitlement);
  try {
    const [before] = await rows();
    const initial = await jazz.db.all(app.synza_activity_log);
    const balances = await allocations();
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    // @lat: [[activity#Retention and deletion]]
    expect(
      await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.change_scheduled" })),
    ).toMatchObject([
      {
        subscriptionId: original,
        planVersionId: before.planVersionId,
        details: { interval: "year", intervalCount: 1 },
      },
    ]);
    await expect(billing.subscribe(quarterly)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: "assigned", interval: "month", intervalCount: 3 }),
        expect.objectContaining({ phase: "scheduled", interval: "year", intervalCount: 1 }),
      ]),
    );
    const first = schedule.phases[1]!.metadata.synza_subscription_id;
    apply("unpaid");
    expect(await billing.subscribe(annual)).toEqual({ status: "pending", paymentUrl: null });
    expect(await rows()).toMatchObject([{ eligibility: "ineligible", billingInterval: "month" }]);
    remote.status = "active";
    const delivery = event("subscription_schedule.updated", schedule);
    expect((await billing.handler(delivery.clone())).status).toBe(204);
    expect((await billing.handler(delivery)).status).toBe(204);
    expect(await rows()).toEqual([{ ...before, billingInterval: "year", billingIntervalCount: 1 }]);
    expect(await allocations()).toEqual(balances);
    expect(await billing.subscribe(annual)).toEqual(accepted);
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      {
        currentAssignmentId: original,
        stripeSubscriptionItemId: "si_target",
        replacementSubscriptionId: null,
      },
    ]);
    // Stripe released the first Schedule. Its release event has not arrived.
    const next = simulateSchedule(f, "sub_sched_two");
    expect(await billing.subscribe(quarterly)).toEqual(scheduled);
    const second = next.schedule.phases[1]!.metadata.synza_subscription_id;
    expect(second).not.toBe(first);
    expect(
      (
        await billing.handler(
          event("subscription_schedule.updated", schedule, "evt_old", `configure:${first}`),
        )
      ).status,
    ).toBe(204);
    expect(
      await jazz.db.all(
        app.synza_stripe_subscription.include({
          replacement: app.synza_subscription.select("id", "phase"),
        }),
      ),
    ).toMatchObject([{ replacement: { id: second, phase: "scheduled" } }]);
    next.apply();
    expect(await billing.subscribe(quarterly)).toEqual(accepted);
    expect(await rows()).toEqual([before]);
    expect(await allocations()).toEqual(balances);
    const activity = (await jazz.db.all(app.synza_activity_log)).filter(
      (row) => !initial.some((previous) => previous.id === row.id),
    );
    const changes = activity.filter((row) => row.kind === "subscription.cycle_changed");
    const year = { interval: "year", intervalCount: 1 };
    const quarter = { interval: "month", intervalCount: 3 };
    expect(changes).toHaveLength(2);
    expect(changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          effectiveAt: new Date(boundary * 1000),
          subscriptionId: original,
          details: { previous: quarter, applied: year },
        }),
        expect.objectContaining({
          effectiveAt: new Date(schedule.phases[1]!.end_date * 1000),
          subscriptionId: original,
          details: { previous: year, applied: quarter },
        }),
      ]),
    );
    expect(activity.filter((row) => row.kind === "subscription.activated")).toHaveLength(0);
    expect(activity.filter((row) => row.kind === "subscription.replaced")).toHaveLength(0);
    remote.schedule = null;
    expect(await billing.cancel({ customerId: "org", planId: "plus" })).toEqual(canceled);
    expect(await billing.resume({ customerId: "org", planId: "plus" })).toEqual(resumed);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Change the billing cycle]]
it("changes only the interval count, then replaces the Plan with Fresh allowances", async () => {
  const offer = plan({
    id: "plus",
    group: "base",
    includes: plus.includes,
    prices: [
      { interval: "month", amount: 10 },
      { interval: "month", intervalCount: 3, amount: 20 },
    ],
  });
  const f = await setup(quarterly, offer);
  const { billing, apply, original, jazz, close } = f;
  try {
    const monthly = { ...annual, interval: "month" } as const;
    expect(await billing.subscribe(monthly)).toEqual(scheduled);
    apply();
    expect(await billing.subscribe(monthly)).toEqual(accepted);
    expect(await jazz.db.all(app.synza_subscription.where({ id: original }))).toMatchObject([
      { billingInterval: "month", billingIntervalCount: 1, endedAt: null },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    const next = simulateSchedule(f, "sub_sched_next");
    const replacement = { ...source, intervalCount: 3 };
    expect(await billing.subscribe(replacement)).toEqual(scheduled);
    next.apply();
    expect(await billing.subscribe(replacement)).toEqual(accepted);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      { currentAssignmentId: next.schedule.phases[1]!.metadata.synza_subscription_id },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Change a Plan#Change timing]]
it.each([true, false])("schedules a lower price by default (cross-cycle: %s)", async (cross) => {
  const { billing, requests, close } = await setup(cross ? annual : quarterly);
  try {
    const go = { ...source, intervalCount: 3 };
    expect(await billing.subscribe(go)).toEqual(scheduled);
    expect(requests[1]?.get("phases[1][billing_cycle_anchor]")).toBe(cross ? "phase_start" : null);
    expect(requests[1]?.get("phases[1][duration][interval_count]")).toBe("3");
  } finally {
    await close();
  }
});

// @lat: [[subscription#Trial access]]
it.each([false, true])(
  "preserves a verified source trial (future target trial: %s)",
  async (trial) => {
    const { billing, remote, schedule, requests, state, notices, jazz, close } = await setup();
    try {
      Object.assign(remote, { status: "trialing", trial_end: boundary });
      schedule.phases[0]!.trial_end = boundary;
      const send = state.schedule;
      state.schedule = async (path, body) => {
        const response = await send(path, body);
        if (!trial || !body.has("end_behavior")) return response;
        schedule.phases[1]!.trial_end = boundary + 3600;
        const result = await response.json();
        return Response.json({ ...result, phases: schedule.phases });
      };
      if (trial)
        await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      else expect(await billing.subscribe(annual)).toEqual(scheduled);
      expect(requests[1]?.get("phases[0][trial_end]")).toBe(String(boundary));
      expect(requests[1]?.has("phases[1][trial_end]")).toBe(false);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      expect(
        await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.change_scheduled" })),
      ).toHaveLength(trial ? 0 : 1);
      expect(notices).toEqual(trial ? [] : ["customer.updated"]);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Scheduled activation]]
it.each(["attached", "detached"])("rejects a target trial with a %s Schedule", async (state) => {
  const { billing, schedule, apply, notices, remote, close } = await setup();
  try {
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    notices.length = 0;
    apply();
    if (state === "attached") schedule.phases[1]!.trial_end = boundary + 3600;
    else Object.assign(remote, { schedule: null, trial_end: boundary + 3600 });
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(notices).toEqual([]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Subscription operations]]
it.each(["unsupported settings", "an unverified trial"])(
  "rejects %s before migration",
  async (reason) => {
    const { billing, calls, remote, close } = await setup();
    try {
      if (reason === "an unverified trial") remote.status = "trialing";
      else Object.assign(remote, { invoice_settings: { footer: "custom" } });
      await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
      expectVerifiedWrites(calls);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Scheduled activation]]
it("confirms future terms, rechecks repeats and rebinds only on eligible application", async () => {
  const { billing, original, requests, calls, apply, event, schedule, jazz, close, notices } =
    await setup();
  try {
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expect(calls).toEqual([get, migrate, update]);
    expect(requests[0]?.get("from_subscription")).toBe("sub_one");
    expect(Object.fromEntries(requests[1]!)).toMatchObject({
      "phases[0][items][0][price]": "price_go",
      "phases[0][items][0][quantity]": "1",
      "phases[0][end_date]": String(boundary),
      "phases[0][metadata][synza_subscription_id]": original,
      "phases[1][items][0][price]": "price_annual",
      "phases[1][items][0][quantity]": "1",
      "phases[1][billing_cycle_anchor]": "phase_start",
      "phases[1][proration_behavior]": "none",
      proration_behavior: "none",
    });
    calls.length = 0;
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expectVerifiedWrites(calls);
    calls.length = 0;
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    apply();
    const delivery = event("subscription_schedule.updated", schedule);
    expect((await billing.handler(delivery.clone())).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
    await billing.report(usage);
    expect((await billing.handler(delivery)).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      {
        id: original,
        currentAssignmentId: schedule.phases[1]!.metadata.synza_subscription_id,
        stripeSubscriptionItemId: "si_target",
        replacementSubscriptionId: null,
      },
    ]);
    expect(notices.filter((x) => x === "customer.updated")).toHaveLength(2);
    expectVerifiedWrites(calls);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Scheduled activation]]
it("does not grant from phase alone, wrong Price or a missing Schedule", async () => {
  const { billing, remote, item, schedule, apply, calls, close } = await setup();
  try {
    await billing.subscribe(annual);
    remote.schedule = null;
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    remote.schedule = schedule;
    schedule.current_phase = { start_date: boundary, end_date: boundary + 31536000 };
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    apply();
    item.price.id = "wrong";
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    item.price.id = "price_annual";
    remote.schedule = null;
    expect(await billing.subscribe(annual)).toEqual(accepted);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([migrate, update]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
it("does not restore a restricted source from target-only eligibility", async () => {
  const { billing, remote, apply, notices, close } = await setup();
  try {
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    remote.status = "unpaid";
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expect((await billing.check(usage)).allowed).toBe(false);
    remote.status = "active";
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    apply("unpaid");
    expect(await billing.subscribe(annual)).toMatchObject({ status: "pending" });
    expect((await billing.check(usage)).allowed).toBe(false);
    notices.length = 0;
    Object.assign(remote, { status: "active", pause_collection: { behavior: "void" } });
    expect(await billing.subscribe(annual)).toMatchObject({ status: "pending" });
    expect((await billing.check(usage)).allowed).toBe(false);
    Object.assign(remote, { status: "trialing", pause_collection: null });
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(notices).toEqual([]);
    remote.status = "active";
    expect(await billing.subscribe(annual)).toEqual(accepted);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
  } finally {
    await close();
  }
});

// @lat: [[subscription#Scheduled activation]]
it("preserves restrictions despite ambiguous scheduled terms, then grants once on recovery", async () => {
  const { billing, remote, event, apply, close, jazz } = await setup();
  try {
    await billing.subscribe(annual);
    apply("unpaid");
    const target = remote.metadata;
    remote.metadata = { synza_subscription_id: "other" };
    expect(
      (await billing.handler(event("customer.subscription.updated", remote))).status,
    ).toBeGreaterThanOrEqual(500);
    expect((await billing.check(usage)).allowed).toBe(false);
    remote.metadata = target;
    remote.status = "past_due";
    expect(await billing.subscribe(annual)).toMatchObject({ status: "pending" });
    expect((await billing.check(usage)).allowed).toBe(false);
    remote.status = "active";
    expect(await billing.subscribe(annual)).toEqual(accepted);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
    expect(
      await jazz.db.all(
        app.synza_activity_log.where({
          kind: "subscription.replaced",
          subscriptionId: target.synza_subscription_id,
        }),
      ),
    ).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Change the billing cycle]]
it.effect.each(["setup", "selection"])(
  "accepts the requested cycle applied to the same assignment during %s",
  (stage) =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      yield* TestClock.setTime((boundary - 600) * 1000);
      const fixture = checkout();
      fixture.item.current_period_end = boundary;
      fixture.item.price.id = "price_plus";
      const catalog = prepareCatalog([go, plus], "usd");
      const ctx = authorityContext(right, catalog, fixture.options);
      yield* publishCatalog(ctx, { approve: () => true });
      yield* saveCustomer(left, app, { id: "org" });
      assert.deepEqual(yield* subscribe(ctx, quarterly), accepted);
      const { apply, original } = simulateSchedule(fixture);
      const winner = Effect.gen(function* () {
        ctx.identify = () => ({ id: "org", name: "Winner", email: "winner@example.com" });
        assert.deepEqual(
          yield* subscribe.execute(
            ctx,
            new Request(`${origin}/synza/api/subscribe`, { method: "POST" }),
            annual,
          ),
          scheduled,
        );
        apply();
        yield* TestClock.setTime((boundary + 1) * 1000);
        assert.deepEqual(yield* subscribe(ctx, annual), accepted);
        fixture.calls.length = 0;
      });
      const retry = authorityContext(beforeFirstCommit(left, winner), catalog, fixture.options);
      retry.identify = ({ action }) =>
        action === "subscribe" ? { id: "org", name: "Retry" } : null;
      assert.deepEqual(
        yield* stage === "selection"
          ? subscribe(retry, annual)
          : subscribe.execute(
              retry,
              new Request(`${origin}/synza/api/subscribe`, { method: "POST" }),
              annual,
            ),
        accepted,
      );
      assert.deepInclude((yield* left.all(app.synza_customer))[0], {
        name: stage === "setup" ? "Retry" : "Winner",
        email: "winner@example.com",
      });
      assert.deepStrictEqual(fixture.calls, []);
      const assignments = yield* left.all(app.synza_subscription.where({ phase: "accepted" }));
      assert.lengthOf(assignments, 1);
      assert.deepInclude(assignments[0], {
        id: original,
        billingInterval: "year",
        billingIntervalCount: 1,
      });
      assert.lengthOf(
        yield* left.all(app.synza_activity_log.where({ kind: "subscription.cycle_changed" })),
        1,
      );
    }),
);

// @lat: [[allowance#Reset and lifecycle ordering]]
it.effect("serializes Report with delayed scheduled activation across Jazz clients", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    yield* TestClock.setTime((boundary - 600) * 1000);
    const fixture = checkout();
    const { options, item } = fixture;
    item.current_period_end = boundary;
    const plans = [go, plus];
    const catalog = prepareCatalog(plans, "usd");
    const ctx = authorityContext(right, catalog, options);
    yield* publishCatalog(ctx, { approve: () => true });
    yield* saveCustomer(left, app, { id: "org" });
    assert.deepEqual(yield* subscribe(ctx, { ...source, intervalCount: 3 }), accepted);
    const { apply, original } = simulateSchedule(fixture);
    assert.deepEqual(yield* subscribe(ctx, annual), scheduled);
    assert.isTrue((yield* report({ db: left, tables: app, plans }, usage)).success);
    apply();
    yield* TestClock.setTime((boundary + 1) * 1000);
    const compete = subscribe(ctx, annual).pipe(
      Effect.map((result) => {
        expect(result).toEqual(accepted);
      }),
    );
    expect(
      (yield* report({ db: beforeFirstCommit(left, compete), tables: app, plans }, usage)).success,
    ).toBe(true);
    expect((yield* check({ db: left, tables: app, plans }, usage)).balance).toEqual({
      remaining: 199n,
    });
    expect(
      yield* left.all(app.synza_entitlement.where({ subscriptionId: original })),
    ).toMatchObject([{ balance: 99n }]);
  }),
);

// @lat: [[subscription#Subscription command decisions]]
it("withdraws a scheduled Change before upgrading to another cycle of its target", async () => {
  const fixture = await setup();
  const { billing, close, calls, notices, jazz } = fixture;
  try {
    await billing.subscribe(annual);
    const old = fixture.schedule.phases[1]!.metadata.synza_subscription_id;
    simulateReplacement(fixture);
    notices.length = calls.length = 0;
    expect(await billing.subscribe(quarterly)).toMatchObject({ status: "interaction_required" });
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      release,
      "POST /v1/subscriptions/sub_one",
    ]);
    expect(await jazz.db.all(app.synza_subscription.where({ id: old }))).toMatchObject([
      { phase: "closed" },
    ]);
    expect(notices).toEqual(["customer.updated"]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[subscription#Subscription command decisions]]
it("replaces a paid downgrade with a cycle switch on the assigned Plan", async () => {
  const fixture = await setup(quarterly);
  const { billing, close, calls, state, notices, original } = fixture;
  try {
    expect(await billing.subscribe({ ...source, intervalCount: 3 })).toEqual(scheduled);
    const previous = state.schedule;
    state.schedule = async (path, body) => {
      const result = await previous(path, body);
      if (path.endsWith("/release")) simulateSchedule(fixture, "sub_sched_two");
      return result;
    };
    calls.length = notices.length = 0;
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
      release,
      migrate,
      migrate + "/sub_sched_two",
    ]);
    expect(notices).toEqual(["customer.updated"]);
    expect(fixture.subscription.metadata.synza_subscription_id).toBe(original);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    const rows = (await billing.getCustomer({ id: "org" }))?.subscriptions;
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ planId: "plus", phase: "assigned", interval: "month" }),
        expect.objectContaining({
          planId: "plus",
          phase: "scheduled",
          interval: "year",
          scheduledFor: new Date(boundary * 1000),
        }),
      ]),
    );
  } finally {
    await close();
  }
});

// @lat: [[subscription#Change the billing cycle]]
it("replaces End with a cycle change and keeps its boundary on repeat", async () => {
  const { billing, calls, close, notices } = await setup(quarterly);
  try {
    await billing.cancel({ customerId: "org", planId: "plus" });
    notices.length = calls.length = 0;
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expectVerifiedWrites(calls, "POST /v1/subscriptions/sub_one", migrate, update);
    expect(notices).toEqual(["customer.updated"]);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: "assigned", cancellationScheduledFor: null }),
        expect.objectContaining({
          phase: "scheduled",
          scheduledFor: new Date(boundary * 1000),
          interval: "year",
        }),
      ]),
    );
  } finally {
    await close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it.each([false, true])("withdraws a Change or its superseding End (End: %s)", async (end) => {
  const { billing, requests, calls, close, remote } = await setup();
  try {
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    if (end) {
      expect(await billing.subscribe({ customerId: "org", planId: "free" })).toEqual(scheduled);
      expect(requests[2]?.get("end_behavior")).toBe("cancel");
      expect(requests[2]?.get("phases[0][items][0][quantity]")).toBe("1");
      expect(requests[2]?.has("phases[1][start_date]")).toBe(false);
      expect(remote.cancel_at).toBe(boundary);
    }
    expect(await billing.resume(source)).toEqual(resumed);
    expectVerifiedWrites(calls, migrate, update, ...(end ? [update] : []), release);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "go", phase: "assigned" },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it("supersedes once and applies only the selected Free fallback at termination", async () => {
  const { billing, jazz, remote, event, calls, close } = await setup();
  try {
    await billing.subscribe(annual);
    expect(await billing.cancel(source)).toEqual(canceled);
    expect(await billing.cancel(source)).toEqual(canceled);
    expect(await billing.subscribe({ customerId: "org", planId: "free" })).toEqual(scheduled);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    remote.status = "canceled";
    expect((await billing.handler(event("customer.subscription.deleted", remote))).status).toBe(
      204,
    );
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "free", phase: "assigned" },
    ]);
    expect(
      await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.intent_cleared" })),
    ).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([migrate, update, update]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("does not treat release after the boundary as a successful withdrawal", async () => {
  const { billing, apply, state, calls, close } = await setup();
  try {
    await billing.subscribe(annual);
    const send = state.schedule;
    state.schedule = async (path, body) => {
      apply();
      return send(path, body);
    };
    await expect(billing.resume(source)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
    expectVerifiedWrites(calls, migrate, update, release);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Resume]]
it.each(["cancel", "resume"] as const)(
  "does not %s an applied target as future intent",
  async (action) => {
    const { billing, calls, apply, remote, close } = await setup();
    try {
      remote.status = "past_due";
      expect(await billing.subscribe(annual)).toEqual(scheduled);
      apply("past_due");
      await expect(billing[action](source)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      remote.status = "active";
      await expect(billing[action](source)).rejects.toMatchObject({ code: "CONFLICT" });
      expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
      expect(calls.filter((call) => !call.startsWith("GET "))).toEqual([migrate, update]);
    } finally {
      await close();
    }
  },
);

// @lat: [[stripe#Remote execution and local acceptance]]
it("does not overwrite a conflicting scheduled phase or lose verified restrictions", async () => {
  const { billing, remote, schedule, calls, close } = await setup();
  try {
    await billing.subscribe(annual);
    remote.status = "unpaid";
    schedule.phases[1]!.items[0]!.price = "foreign";
    await expect(billing.cancel(source)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([migrate, update]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("excludes competing writes between migration and configuration", async () => {
  const { state, billing, calls, close } = await setup();
  const send = state.schedule;
  const results: unknown[] = [];
  state.schedule = async (path, body) => {
    const response = await send(path, body);
    if (body.has("from_subscription")) {
      for (const command of [
        () => billing.cancel(source),
        () => billing.resume(source),
        () => billing.subscribe(quarterly),
        () => billing.subscribe(annual),
      ]) {
        results.push(await command().catch((e) => e.code));
      }
    }
    return response;
  };
  try {
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expect(results).toEqual(["CONFLICT", "CONFLICT", "CONFLICT", "OUTCOME_UNKNOWN"]);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([migrate, update]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("does not configure a stale migration after verified termination", async () => {
  const { state, billing, remote, calls, event, close } = await setup();
  const send = state.schedule;
  let receipt = 0;
  state.schedule = async (path, body) => {
    const response = await send(path, body);
    if (body.has("from_subscription")) {
      remote.status = "canceled";
      receipt = (await billing.handler(event("customer.subscription.deleted", remote))).status;
    }
    return response;
  };
  try {
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(receipt).toBe(204);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([migrate]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it.each(["migration", "configuration"] as const)(
  "requires ownership evidence after lost %s",
  async (step) => {
    const { billing, calls, state, event, schedule, close, jazz } = await setup();
    const send = state.schedule;
    state.schedule = async (path, body) => {
      const result = await send(path, body);
      return body.has("from_subscription") === (step === "migration")
        ? Response.json({ object: "subscription_schedule" })
        : result;
    };
    try {
      await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect(calls.filter((c) => c.startsWith("POST"))).toEqual(
        step === "migration" ? [migrate] : [migrate, update],
      );
      expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
        { stripeSubscriptionScheduleId: null },
      ]);
      if (step === "configuration") {
        const key = `configure:${schedule.phases[1]!.metadata.synza_subscription_id}`;
        expect(
          (
            await billing.handler(
              event("subscription_schedule.updated", schedule, "evt_recover", key),
            )
          ).status,
        ).toBe(204);
        expect(await billing.subscribe(annual)).toEqual(scheduled);
        expect(
          await jazz.db.all(
            app.synza_activity_log.where({ kind: "subscription.change_scheduled" }),
          ),
        ).toHaveLength(1);
      }
    } finally {
      await close();
    }
  },
);

// @lat: [[stripe#Remote execution and local acceptance]]
it("reconciles a lost release only with the owned release evidence", async () => {
  const { billing, state, event, schedule, remote, calls, close, client } = await setup();
  try {
    await billing.subscribe(annual);
    const send = state.schedule;
    state.schedule = async (path, body) => {
      await send(path, body);
      return Response.json({});
    };
    let key: string | undefined;
    client.on("request", (e: Stripe.RequestEvent) => {
      if (e.method === "POST") key = e.idempotency_key ?? undefined;
    });
    await expect(billing.resume(source)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    await expect(billing.resume(source)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    const object = {
      ...schedule,
      subscription: null,
      status: "released",
      released_subscription: remote.id,
    };
    expect(key).toBeTruthy();
    expect(
      (await billing.handler(event("subscription_schedule.released", object, "evt_release", key)))
        .status,
    ).toBe(204);
    expect(await billing.resume(source)).toEqual(resumed);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([migrate, update, release]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Scheduled activation]]
it.each(["completed", "released"] as const)(
  "recovers after rollover only with verified %s phase history",
  async (status) => {
    const { billing, apply, state, event, schedule, item, remote, calls, jazz, close } =
      await setup();
    try {
      expect(await billing.subscribe(annual)).toEqual(scheduled);
      apply("past_due");
      expect(await billing.subscribe(annual)).toMatchObject({ status: "pending" });
      remote.status = "active";
      remote.schedule = null;
      item.current_period_start = item.current_period_end;
      item.current_period_end += 31536000;
      vi.setSystemTime((item.current_period_start + 15) * 1000);
      const history = {
        ...schedule,
        status,
        released_subscription: status === "released" ? remote.id : null,
        subscription: status === "completed" ? remote.id : null,
        current_phase: null,
        released_at: status === "released" ? boundary - 1 : null,
        completed_at: status === "completed" ? boundary - 1 : null,
      };
      state.schedule = async () =>
        Response.json(
          { error: { type: "api_error" } },
          {
            status: 503,
            headers: { "stripe-should-retry": "false" },
          },
        );
      const delivery = event(`subscription_schedule.${status}`, history);
      expect((await billing.handler(delivery.clone())).status).toBe(503);
      expect(await jazz.db.all(app.synza_stripe_webhook_event)).toMatchObject([
        { status: "failed", lastFailureCode: "PROVIDER_READ" },
      ]);
      state.schedule = async () => Response.json(history);
      await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      // The source has crossed its ordinary allowance reset.
      expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
      if (status === "completed") {
        history.completed_at = item.current_period_start;
        history.subscription = "sub_other";
        await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
        history.subscription = remote.id;
      } else history.released_at = item.current_period_start;
      const prior = history.phases[1]!;
      prior.trial_end = boundary + 3600;
      await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
      prior.trial_end = null;
      expect((await billing.handler(delivery)).status).toBe(204);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
      expect(
        calls.filter((c) => c === "GET /v1/subscription_schedules/sub_sched_one"),
      ).toHaveLength(status === "completed" ? 5 : 4);
      expect(calls.filter((c) => c.startsWith("POST"))).toEqual([migrate, update]);
    } finally {
      await close();
    }
  },
);

// @lat: [[stripe#Operation identity and correlation]]
it("correlates delayed expiry after a cycle change without changing the successor", async () => {
  const offer = plan({
    ...plus,
    prices: [
      { interval: "month", intervalCount: 3, amount: 5 },
      { interval: "year", amount: 180 },
    ],
  });
  const f = await setup(annual, offer);
  const { billing, jazz, event, calls, notices, close } = f;
  try {
    expect(await billing.subscribe(quarterly)).toEqual(scheduled);
    f.apply();
    expect(await billing.subscribe(quarterly)).toEqual(accepted);
    f.remote.schedule = null;
    const { remote, adjustment, apply } = simulateReplacement(f);
    const change = { ...source, intervalCount: 3 };
    const interaction = { status: "interaction_required" };
    expect(await billing.subscribe(change)).toMatchObject(interaction);
    remote.pending_update = null;
    adjustment.status = "void";
    const expiry = event("customer.subscription.pending_update_expired", remote);
    expect((await billing.handler(event("invoice.voided", adjustment))).status).toBe(204);

    adjustment.id = "in_next";
    adjustment.payments.data[0].invoice = adjustment.id;
    adjustment.status = "open";
    expect(await billing.subscribe(change)).toMatchObject(interaction);
    const pending = remote.pending_update!.metadata.synza_subscription_id;
    expect((await billing.handler(expiry.clone())).status).toBe(503);
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      { currentAssignmentId: f.original, replacementSubscriptionId: pending },
    ]);
    apply();
    expect(await billing.subscribe(change)).toEqual(accepted);
    await billing.report(usage);
    const activity = await jazz.db.all(app.synza_activity_log);
    const assignments = await jazz.db.all(app.synza_subscription);
    calls.length = notices.length = 0;
    expect((await billing.handler(expiry.clone())).status).toBe(204);
    expect((await billing.handler(expiry)).status).toBe(204);
    expect(calls).toEqual([get]);
    expect(notices).toEqual([]);
    expect(await jazz.db.all(app.synza_activity_log)).toEqual(activity);
    expect(await jazz.db.all(app.synza_subscription)).toEqual(assignments);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("does not credit a withdrawn selection for a later application of identical terms", async () => {
  const f = await setup(quarterly);
  const { billing, state, close } = f;
  try {
    await billing.subscribe(annual);
    let result;
    state.beforeSubscription = async () => {
      state.beforeSubscription = async () => {};
      await billing.resume({ customerId: "org", planId: "plus" });
      const next = simulateSchedule(f, "sub_sched_later");
      await billing.subscribe(annual);
      next.apply();
      result = await billing.subscribe(annual);
    };
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(result).toEqual(accepted);
  } finally {
    await close();
  }
});
