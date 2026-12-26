import { assert, it } from "@effect/vitest";
import { Cause, Effect, Exit, Predicate, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { JazzError } from "jazz-tools/effect";
import type Stripe from "stripe";
import { expect, onTestFinished, vi } from "vitest";

import { createSynza } from "synza";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { syncCatalog } from "../../../synza/src/catalog/publication.ts";
import { prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { upsertCustomer } from "../../../synza/src/customer/operations.ts";
import { report, check } from "../../../synza/src/entitlement/usage.ts";
import { cancel, subscribe } from "../../../synza/src/subscription/operations.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import {
  accepted,
  setupPlanChange,
  simulateReplacement,
  usage,
  authorityContext,
  checkout,
  plus as plusPlan,
} from "../api/checkout.ts";
import { simulateSchedule } from "../api/schedule.ts";

const go = { customerId: "org", planId: "go" } as const;
const quarterly = { ...go, intervalCount: 3 };
const plus = { ...quarterly, planId: "plus", interval: "month" } as const;
const annual = { ...go, planId: "plus", interval: "year", intervalCount: 1 } as const;
const scheduled = { status: "scheduled", paymentUrl: null } as const;
const current = app.synza_subscription.where({ phase: "accepted", endedAt: null });
const future = app.synza_subscription.where({ phase: "scheduled" });
const attach = "POST /v1/subscription_schedules";
const edit = `${attach}/sub_sched_one`;

async function setup(source: "go" | "plus" = "go", offer = plusPlan) {
  const fixture = await setupPlanChange(offer);
  onTestFinished(fixture.close);
  const change = simulateSchedule(fixture);
  const { billing, calls, observer, item } = fixture;
  if (source === "plus") item.price.id = "price_plus";
  expect(await billing.subscribe(source === "go" ? quarterly : plus)).toEqual(accepted);
  await billing.report(usage);
  calls.length = fixture.notices.length = 0;
  const grants = () => observer.all(app.synza_entitlement.orderBy("id"));
  const writes = () => calls.filter((call) => call.startsWith("POST"));
  const summary = async () => (await billing.getCustomer({ id: "org" }))?.subscriptions;
  const advance = () => {
    vi.setSystemTime((change.boundary + 1) * 1000);
    onTestFinished(() => {
      vi.useRealTimers();
    });
  };
  return { ...fixture, ...change, grants, writes, summary, advance };
}

const upgradePost = "POST /v1/subscriptions/sub_one";

// @lat: [[subscription#Scheduled activation]]
it.each(["withdrawal", "replacement"])(
  "does not confirm a stale target when %s resolves during a repeat",
  async (outcome) => {
    const { billing, jazz, observer, control, options, remote, event, calls, subscriptionState } =
      await setup("plus");
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    control.loseEdit = true;
    await expect(billing.resume({ customerId: "org", planId: "plus" })).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    control.loseEdit = false;
    expect(await observer.all(future)).toHaveLength(1);
    let winner: Awaited<ReturnType<typeof subscriptionState>> | undefined;
    const resolveWithdrawal = Effect.promise(async () => {
      const response = await billing.handler(event("customer.subscription.updated", remote));
      expect(response.status).toBe(204);
      expect(await observer.all(future)).toEqual([]);
      if (outcome === "replacement") expect(await billing.subscribe(quarterly)).toEqual(scheduled);
      winner = await subscriptionState();
      calls.length = 0;
    });
    const repeatNotices: string[] = [];
    const repeat = createSynza({
      ...options,
      plans: [...options.plans, plusPlan],
      storage: { type: "host", load: () => ({ jazz, app }) },
      on: {
        "*": ({ event }) => {
          repeatNotices.push(event.name);
        },
      },
      provider: {
        ...options.provider,
        connect(...args) {
          const connected = options.provider.connect(...args);
          const scheduleChange = connected.subscription.scheduleChange;
          if (!scheduleChange) throw Error("Expected Schedule support");
          return {
            ...connected,
            subscription: {
              ...connected.subscription,
              scheduleChange: (selection) =>
                Effect.andThen(resolveWithdrawal, scheduleChange(selection)),
            },
          };
        },
      },
    });
    onTestFinished(() => repeat.close());
    await expect(repeat.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await subscriptionState()).toEqual(winner);
    expect(calls).toEqual([]);
    expect(repeatNotices).toEqual([]);
  },
);

async function finalPhase() {
  const f = await setup("plus");
  const { billing, schedule, item, calls, notices } = f;
  expect(await billing.subscribe(quarterly)).toEqual(scheduled);
  f.advance();
  f.apply();
  f.remote.latest_invoice.status = "paid";
  expect(await billing.subscribe(quarterly)).toEqual(accepted);
  await billing.report(usage);
  const upgrade = simulateReplacement(f);
  upgrade.remote.schedule = schedule.id;
  calls.length = notices.length = 0;
  function split() {
    upgrade.apply();
    const previous = schedule.phases[1];
    const phase = structuredClone(previous);
    previous.end_date = phase.start_date = item.current_period_start;
    phase.items[0].price = item.price.id;
    schedule.phases.push(phase);
    schedule.current_phase = { start_date: phase.start_date, end_date: phase.end_date };
  }
  function release() {
    upgrade.remote.schedule = schedule.subscription = null;
    schedule.released_subscription = upgrade.remote.id;
    schedule.status = "released";
    return billing.handler(f.event("subscription_schedule.released", schedule, "evt_release"));
  }
  return { ...f, ...upgrade, split, release };
}

// @lat: [[stripe#Subscription operations]]
it.each(["direct", "delivery", "lost response"])(
  "accepts one split-phase upgrade: %s",
  async (path) => {
    const {
      billing,
      state,
      remote,
      split,
      release,
      event,
      item,
      schedule,
      grants,
      writes,
      observer,
      notices,
    } = await finalPhase();
    const before = await grants();
    const [start] = await observer.all(app.synza_stripe_subscription);
    const replaced = app.synza_activity_log.where({ kind: "subscription.replaced" });
    const prior = await observer.all(replaced);
    const update = state.update;
    state.update = async (body) => {
      const response = await update(body);
      if (path === "delivery") return response;
      split();
      return Response.json(path === "direct" ? remote : {});
    };
    if (path === "direct") expect(await billing.subscribe(plus)).toEqual(accepted);
    else {
      if (path === "delivery") {
        expect((await billing.subscribe(plus)).status).toBe("interaction_required");
        split();
      } else
        await expect(billing.subscribe(plus)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect(
        (await billing.handler(event("customer.subscription.pending_update_applied", remote)))
          .status,
      ).toBe(204);
    }
    expect(item.current_period_end).toBeGreaterThan(schedule.current_phase.end_date);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
    await billing.report(usage);
    await expect(billing.cancel({ customerId: "org", planId: "plus" })).rejects.toMatchObject({
      code: "OUTCOME_UNKNOWN",
    });
    expect(await observer.all(current)).toMatchObject([
      { id: remote.metadata.synza_subscription_id, accessEndsAt: null },
    ]);
    expect((await release()).status).toBe(204);
    expect((await release()).status).toBe(204);
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      {
        stripeStartInvoiceId: start.stripeStartInvoiceId,
        stripeSubscriptionScheduleId: null,
        replacementSubscriptionId: null,
        currentAssignmentId: remote.metadata.synza_subscription_id,
      },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    expect(await grants()).toHaveLength(before.length + 1);
    expect(await observer.all(replaced)).toHaveLength(prior.length + 1);
    expect(notices).toEqual(["customer.updated"]);
    expect(writes()).toEqual([upgradePost]);
  },
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it("reports acceptance when release settles the upgrade before its response", async () => {
  const { billing, state, split, release, remote, writes, notices, observer } = await finalPhase();
  const update = state.update;
  const deliveries: number[] = [];
  state.update = async (body) => {
    await update(body);
    split();
    const response = Response.json(remote);
    deliveries.push((await release()).status);
    await billing.report(usage);
    return response;
  };
  expect(await billing.subscribe(plus)).toEqual(accepted);
  expect(deliveries).toEqual([204]);
  expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
    {
      currentAssignmentId: remote.metadata.synza_subscription_id,
      stripeSubscriptionScheduleId: null,
      replacementSubscriptionId: null,
    },
  ]);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
  expect(writes()).toEqual([upgradePost]);
  expect(notices).toEqual(["customer.updated"]);
});

// @lat: [[stripe#Subscription operations]]
it("retains a pending anchor first observed by refused Schedule Cancel", async () => {
  const { billing, options, jazz, observer, state, remote, split, grants, writes } =
    await finalPhase();
  const before = await grants();
  const update = state.update;
  state.update = async (body) => {
    await update(body);
    return Response.json({});
  };
  await expect(billing.subscribe(plus)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  await expect(billing.cancel(go)).rejects.toMatchObject({ code: "CONFLICT" });
  await billing.close();
  const restarted = createSynza({
    ...options,
    plans: [...options.plans, plusPlan],
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  onTestFinished(() => restarted.close());
  const anchor = remote.pending_update!.billing_cycle_anchor;
  remote.pending_update!.billing_cycle_anchor = anchor + 1;
  split();
  await expect(restarted.subscribe(plus)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
    { replacementAnchorAt: new Date(anchor * 1000), pendingMutation: null },
  ]);
  expect(await grants()).toEqual(before);
  expect(writes()).toEqual([upgradePost]);
});

// @lat: [[stripe#Subscription operations]]
it("rejects attached pending Cancel and continues only the original adjustment across release", async () => {
  const { billing, adjustment, apply, observer, writes, grants, notices, release, event } =
    await finalPhase();
  const before = await grants();
  const payment = await billing.subscribe(plus);
  expect(payment.status).toBe("interaction_required");
  const source = await observer.all(current);
  await expect(billing.cancel(go)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await observer.all(current)).toEqual(source);
  expect(await billing.subscribe(plus)).toEqual(payment);
  expect((await release()).status).toBe(204);
  expect(await billing.subscribe(plus)).toEqual(payment);
  expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
    { stripeSubscriptionScheduleId: null, stripeReplacementInvoiceId: adjustment.id },
  ]);
  expect(notices).toEqual([]);
  expect(await grants()).toEqual(before);
  apply();
  expect((await billing.handler(event("invoice.paid", adjustment))).status).toBe(204);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
  expect(writes()).toEqual([upgradePost]);
});

// @lat: [[stripe#Operation identity and correlation]]
it.each(["release", "command"])(
  "verifies early expiry separately from renewal by %s",
  async (path) => {
    const { billing, remote, item, adjustment, observer, grants, writes, release, notices } =
      await finalPhase();
    const before = await grants();
    const [source] = await observer.all(current);
    await billing.subscribe(plus);
    remote.pending_update = null;
    remote.status = "past_due";
    item.current_period_start = item.current_period_end;
    item.current_period_end += 100;
    remote.latest_invoice = {
      ...adjustment,
      id: "in_renewal",
      billing_reason: "subscription_cycle",
    };
    remote.schedule = null;
    if (path === "release") expect((await release()).status).toBe(503);
    else await expect(billing.subscribe(plus)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeReplacementInvoiceId: adjustment.id },
    ]);
    adjustment.status = "void";
    if (path === "release") expect((await release()).status).toBe(204);
    else await expect(billing.subscribe(plus)).rejects.toMatchObject({ code: "PAYMENT_REQUIRED" });
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      {
        currentAssignmentId: source.id,
        status: "past_due",
        stripeReplacementInvoiceId: null,
        replacementSubscriptionId: null,
        stripeSubscriptionScheduleId: null,
      },
    ]);
    expect(await grants()).toEqual(before);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(notices).toEqual([]);
    expect(writes()).toEqual([upgradePost]);
  },
);

// @lat: [[stripe#Subscription operations]]
it.each(["foreign", "future", "discount", "cancel"])(
  "refuses an incompatible final attachment: %s",
  async (reason) => {
    const { billing, remote, schedule, grants, writes, observer } = await finalPhase();
    const before = await grants();
    const phase = schedule.phases[1];
    if (reason === "foreign") remote.schedule = "sub_sched_other";
    if (reason === "future")
      schedule.phases.push({
        ...structuredClone(phase),
        start_date: phase.end_date,
        end_date: phase.end_date + 100,
      });
    if (reason === "discount") phase.discounts.push("di_custom");
    if (reason === "cancel") schedule.end_behavior = "cancel";
    await expect(billing.subscribe(plus)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(writes()).toEqual([]);
    expect(await grants()).toEqual(before);
    expect(await observer.all(app.synza_subscription.where({ phase: "pending" }))).toEqual([]);
  },
);

// @lat: [[stripe#Subscription operations]]
it("preserves the full upgraded period when the final phase matches it", async () => {
  const { billing, split, schedule, item, observer, writes } = await finalPhase();
  await billing.subscribe(plus);
  split();
  schedule.current_phase.end_date = schedule.phases[2].end_date = item.current_period_end;
  expect(await billing.subscribe(plus)).toEqual(accepted);
  expect(await billing.cancel({ customerId: "org", planId: "plus" })).toEqual({
    status: "scheduled",
  });
  expect(await observer.all(current)).toMatchObject([
    { accessEndsAt: new Date(item.current_period_end * 1000) },
  ]);
  expect(writes()).toEqual([upgradePost, edit]);
});

// @lat: [[stripe#Subscription operations]]
it("uses Subscription cancellation after detachment without a release event", async () => {
  const { billing, remote, apply, item, observer, writes } = await finalPhase();
  await billing.subscribe(plus);
  remote.schedule = null;
  expect(await billing.cancel(go)).toEqual({ status: "scheduled" });
  expect((await billing.subscribe(plus)).status).toBe("interaction_required");
  apply();
  expect(await billing.subscribe(plus)).toEqual(accepted);
  expect(await observer.all(current)).toMatchObject([
    { accessEndsAt: new Date(item.current_period_end * 1000) },
  ]);
  expect(writes()).toEqual([upgradePost, upgradePost]);
});

// @lat: [[subscription#Renewal and payment failure]]
it.each([
  { path: "command", failure: "INVALID_EVIDENCE" },
  { path: "delivery", failure: "INVALID_EVIDENCE" },
  { path: "delivery and command", failure: "PROVIDER_READ" },
])(
  "preserves access loss on Upgrade Schedule failure: $path, $failure",
  async ({ path, failure }) => {
    const {
      billing,
      state,
      remote,
      event,
      adjustment,
      schedule,
      writes,
      grants,
      observer,
      notices,
    } = await finalPhase();
    const before = await grants();
    const payment = await billing.subscribe(plus);
    const send = () =>
      billing.handler(event("customer.subscription.updated", remote, "evt_restrict"));
    const retrieve = state.schedule;
    remote.status = "unpaid";
    if (failure === "PROVIDER_READ") {
      state.schedule = async () =>
        Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    } else schedule.phases[1].discounts.push("di_custom");

    // @lat: [[webhookProcessing#Failure and continuation]]
    const receipts = app.synza_stripe_webhook_event;
    if (path !== "command") {
      expect((await send()).status).toBe(503);
      expect(await observer.all(receipts)).toMatchObject([
        { status: "failed", lastFailureCode: failure },
      ]);
      expect((await billing.check(usage)).allowed).toBe(false);
    }
    if (path !== "delivery") {
      const error = await billing.subscribe(plus).catch((cause: unknown) => cause);
      expect(error).toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect(JSON.stringify(error)).not.toContain(schedule.id);
      expect(privateCause(privateCause(error))).toMatchObject({
        _tag: failure === "PROVIDER_READ" ? "StripeReadFailed" : "SubscriptionConflict",
      });
      expect((await billing.check(usage)).allowed).toBe(false);
    }
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeReplacementInvoiceId: adjustment.id, stripeSubscriptionScheduleId: schedule.id },
    ]);
    expect(notices).toEqual(["customer.updated"]);
    remote.status = "active";
    state.schedule = retrieve;
    schedule.phases[1].discounts = [];
    if (path !== "command") {
      expect((await send()).status).toBe(204);
      expect(await observer.all(receipts)).toMatchObject([
        { status: "processed", attemptCount: 2, lastFailureCode: null },
      ]);
    }
    expect(await billing.subscribe(plus)).toEqual(payment);
    expect(await grants()).toEqual(before);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(writes()).toEqual([upgradePost]);
  },
);

// @lat: [[stripe#Subscription operations]]
it("starts an upgrade after verified release without a Schedule event", async () => {
  const { billing, remote, observer, writes } = await finalPhase();
  remote.schedule = null;
  expect((await billing.subscribe(plus)).status).toBe("interaction_required");
  expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
    { stripeSubscriptionScheduleId: null },
  ]);
  expect(writes()).toEqual([upgradePost]);
});

// @lat: [[stripe#Subscription operations]]
it("cancels the attached source only after verifying adjustment expiry", async () => {
  const { billing, remote, adjustment, writes, observer, item } = await finalPhase();
  await billing.subscribe(plus);
  remote.pending_update = null;
  await expect(billing.cancel(go)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(writes()).toEqual([upgradePost]);
  adjustment.status = "void";
  expect(await billing.cancel(go)).toEqual({ status: "scheduled" });
  expect(writes()).toEqual([upgradePost, edit]);
  expect(await observer.all(current)).toMatchObject([
    { accessEndsAt: new Date(item.current_period_end * 1000) },
  ]);
  expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
    { replacementSubscriptionId: null },
  ]);
});

// @lat: [[subscription#Subscription command decisions]]
it("requires explicit Resume before attaching a Schedule after ordinary End", async () => {
  const { billing, boundary, calls, remote, writes } = await setup();
  expect(await billing.cancel(go)).toEqual({ status: "scheduled" });
  calls.length = 0;
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(writes()).toEqual([]);
  expect(remote.schedule).toBeNull();
  expect(remote.cancel_at).toBe(boundary);
  expect(await billing.resume(go)).toEqual({ status: "accepted" });
  expect(await billing.subscribe(annual)).toEqual(scheduled);
});

// @lat: [[subscription#Change a Plan#Change timing]]
it.each([
  // The transport maps equal amounts to one Price. Check both Plan versions and phase metadata.
  {
    reason: "equal price, same cycle",
    amountCents: "1000",
    interval: "month",
    intervalCount: 3,
    price: "price_go",
  },
  {
    reason: "higher price, different count",
    amountCents: "2000",
    interval: "month",
    intervalCount: 6,
    price: "price_plus",
  },
  {
    reason: "higher price, annual cycle",
    amountCents: "18000",
    interval: "year",
    intervalCount: 1,
    price: "price_annual",
  },
] as const)(
  "schedules Go to Plus without an immediate charge: $reason",
  async ({ amountCents, interval, intervalCount, price }) => {
    const cycle = { ...plus, interval, intervalCount };
    const { billing, boundary, calls, edits, grants, item, observer, schedule, summary, writes } =
      await setup("go", {
        ...plusPlan,
        prices: [
          { amountCents, interval, intervalCount },
          ...(plusPlan.prices ?? []).filter((term) => term.interval !== interval),
        ],
      });
    const before = await grants();
    const [source] = await observer.all(current);
    expect(await billing.subscribe(cycle)).toEqual(scheduled);
    // @lat: [[stripe#Subscription operations]]
    expect(writes()).toEqual([attach, edit]);
    expect(Object.fromEntries(edits[0])).toMatchObject({
      proration_behavior: "none",
      "phases[1][duration][interval]": interval,
      "phases[1][proration_behavior]": "none",
    });
    expect(edits[0].get("phases[1][duration][interval_count]") ?? "1").toBe(String(intervalCount));
    const targets = await observer.all(future);
    expect(targets).toHaveLength(1);
    const [target] = targets;
    expect(target.planVersionId).not.toBe(source.planVersionId);
    expect(target).toMatchObject({
      sourceAssignmentId: source.id,
      billingInterval: interval,
      billingIntervalCount: intervalCount,
    });
    expect(await observer.all(app.synza_subscription.where({ phase: "pending" }))).toEqual([]);
    expect(schedule.phases).toMatchObject([
      {
        start_date: item.current_period_start,
        end_date: boundary,
        items: [{ price: "price_go", quantity: 1 }],
      },
      {
        start_date: boundary,
        billing_cycle_anchor: "phase_start",
        proration_behavior: "none",
        metadata: { synza_subscription_id: target.id },
        items: [{ price, quantity: 1 }],
      },
    ]);
    expect(schedule.phases[0].metadata.synza_subscription_id).toBe(source.id);
    expect(await summary()).toContainEqual(
      expect.objectContaining({
        planId: "plus",
        phase: "scheduled",
        scheduledFor: new Date(boundary * 1000),
      }),
    );
    const subscriptions = await observer.all(app.synza_subscription.orderBy("id"));
    const history = await observer.all(app.synza_activity_log.orderBy("id"));
    calls.length = 0;
    expect(await billing.subscribe(cycle)).toEqual(scheduled);
    expect(calls).toEqual([]);
    expect(await observer.all(app.synza_subscription.orderBy("id"))).toEqual(subscriptions);
    expect(await observer.all(app.synza_activity_log.orderBy("id"))).toEqual(history);
    expect(await observer.all(current)).toEqual([source]);
    expect(await grants()).toEqual(before);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(
      await observer.all(app.synza_activity_log.where({ kind: "subscription.change_scheduled" })),
    ).toHaveLength(1);
  },
);

// @lat: [[subscription#Subscription command decisions]]
it("edits the owned Schedule directly to replace a cycle switch with a downgrade", async () => {
  const { billing, calls, schedule, writes, boundary, grants, edits } = await setup("plus");
  const before = await grants();
  await billing.subscribe(annual);
  calls.length = 0;
  expect(await billing.subscribe(quarterly)).toEqual(scheduled);
  expect(writes()).toEqual([edit]);
  expect(Object.fromEntries(edits[1])).toMatchObject({
    "phases[1][duration][interval]": "month",
    "phases[1][duration][interval_count]": "3",
  });
  expect(schedule.phases).toMatchObject([
    { end_date: boundary, items: [{ price: "price_plus" }] },
    { start_date: boundary, items: [{ price: "price_go" }] },
  ]);
  expect(await grants()).toEqual(before);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
});

// @lat: [[customer#Customer summaries]]
it("shows only confirmed terms through a lost replacement, continuation and withdrawal", async () => {
  const { billing, boundary, control, observer, grants, writes, notices, events } =
    await setup("plus");
  const before = await grants();
  const assigned = expect.objectContaining({
    phase: "assigned",
    planId: "plus",
    interval: "month",
    intervalCount: 3,
    scheduledFor: null,
    cancellationScheduledFor: null,
  });
  const futureTerms = {
    phase: "scheduled",
    scheduledFor: new Date(boundary * 1000),
    billingStatus: null,
    currentPeriodStart: null,
    currentPeriodEnd: null,
    cancellationScheduledFor: null,
  };
  const read = async () => {
    const customer = await billing.getCustomer({ id: "org" });
    expect((await billing.listCustomers({ planIds: ["plus"] })).data).toEqual([customer]);
    expect((await billing.listCustomers({ planIds: ["go"] })).total).toBe(0);
    expect(customer?.entitlements).toMatchObject([{ featureId: "credits", remaining: 199n }]);
    return customer?.subscriptions;
  };
  expect(await billing.subscribe(annual)).toEqual(scheduled);
  const confirmed = await read();
  expect(confirmed).toHaveLength(2);
  expect(confirmed).toEqual(
    expect.arrayContaining([
      assigned,
      { ...futureTerms, planId: "plus", interval: "year", intervalCount: 1 },
    ]),
  );
  const activity = () => observer.all(app.synza_activity_log.orderBy("id"));
  const prior = await activity();
  events.length = notices.length = 0;
  control.loseEdit = true;
  await expect(billing.subscribe(quarterly)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  control.loseEdit = false;
  expect(await read()).toEqual(confirmed);
  expect(await activity()).toEqual(prior);
  expect(notices).toEqual([]);

  // @lat: [[subscription#Pending payments and unknown outcomes]]
  expect(await billing.subscribe(quarterly)).toEqual(scheduled);
  expect(await billing.subscribe(quarterly)).toEqual(scheduled);
  const replaced = await read();
  expect(replaced).toHaveLength(2);
  expect(replaced).toEqual(
    expect.arrayContaining([
      assigned,
      { ...futureTerms, planId: "go", interval: "month", intervalCount: 3 },
    ]),
  );
  expect(writes()).toEqual([attach, edit, edit]);
  expect(notices).toEqual(["customer.updated"]);
  // @lat: [[activity#Activity kinds]]
  const cleared = () =>
    observer.all(app.synza_activity_log.where({ kind: "subscription.intent_cleared" }));
  expect(await cleared()).toHaveLength(1);
  expect(
    (await activity()).filter((row) => row.kind === "subscription.change_scheduled"),
  ).toHaveLength(2);
  expect(await billing.resume({ customerId: "org", planId: "plus" })).toEqual({
    status: "accepted",
  });
  expect(await read()).toEqual([assigned]);
  expect(await cleared()).toHaveLength(2);
  // @lat: [[activity#Activity inspection]]
  const page = await billing.listActivity({ customerId: "org" });
  const scheduledGo = page.data.find(
    (row) => row.name === "subscription.change_scheduled" && row.payload.target.planId === "go",
  );
  expect(scheduledGo?.payload).toMatchObject({
    effectiveAt: futureTerms.scheduledFor,
    source: { planId: "plus" },
    target: { planId: "go", interval: "month", intervalCount: 3 },
  });
  const clearedGo = page.data.find(
    (row) => row.name === "subscription.intent_cleared" && row.payload.target?.planId === "go",
  );
  expect(clearedGo?.payload).toMatchObject({
    effectiveAt: expect.any(Date),
    scheduledFor: null,
    endsAt: null,
    target: { planId: "go", interval: null, intervalCount: null },
  });
  expect(await grants()).toEqual(before);
  expect(writes()).toEqual([attach, edit, edit, edit]);
  expect(notices).toEqual(["customer.updated", "customer.updated"]);
  // @lat: [[webhook#Commercial occurrences]]
  expect(events).toMatchObject([
    { name: "customer.updated" },
    {
      name: "subscription.intent_cleared",
      payload: {
        target: { planId: "plus", interval: "year" },
        scheduledFor: futureTerms.scheduledFor,
      },
    },
    {
      name: "subscription.change_scheduled",
      payload: {
        source: { planId: "plus" },
        target: { planId: "go" },
        scheduledFor: futureTerms.scheduledFor,
      },
    },
    { name: "customer.updated" },
    {
      name: "subscription.intent_cleared",
      payload: { target: { planId: "go", intervalCount: 3 } },
    },
  ]);
});

// @lat: [[subscription#Change the billing cycle]]
it("keeps the assigned version for a cycle change and its repeat after the Plan moves Groups", async () => {
  const { options, jazz, observer, calls, grants } = await setup("plus");
  const changed = createSynza({
    ...options,
    plans: [...options.plans, { ...plusPlan, group: "other" }],
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  onTestFinished(() => changed.close());
  await changed.syncCatalog();
  const [source] = await observer.all(current);
  const before = await grants();
  calls.length = 0;
  expect(await changed.subscribe(plus)).toEqual(accepted);
  await expect(changed.subscribe({ ...annual, forceCheckout: true })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(calls).toEqual([]);
  expect(await changed.subscribe(annual)).toEqual(scheduled);
  const targets = await observer.all(future);
  expect(targets).toMatchObject([
    { sourceAssignmentId: source.id, planVersionId: source.planVersionId, billingInterval: "year" },
  ]);
  calls.length = 0;
  expect(await changed.subscribe({ ...annual, forceCheckout: true })).toEqual(scheduled);
  expect(calls).toEqual([]);
  expect(await observer.all(future)).toEqual(targets);
  expect(await observer.all(current)).toEqual([source]);
  expect(await grants()).toEqual(before);
});

// @lat: [[subscription#Change the billing cycle]]
it("applies a new cycle on the same assignment and keeps consumption and reset anchors", async () => {
  const { billing, apply, advance, grants, observer, calls, notices, events } = await setup("plus");
  events.length = 0;
  const before = await grants();
  const replaced = app.synza_activity_log.where({ kind: "subscription.replaced" }).orderBy("id");
  const prior = await observer.all(replaced);
  const [source] = await observer.all(current);
  expect(await billing.subscribe(annual)).toEqual(scheduled);
  const assignments = await observer.all(app.synza_subscription.orderBy("id"));
  const [selection] = await observer.all(future);
  expect(await observer.all(current)).toEqual([source]);
  expect(notices).toEqual(["customer.updated"]);
  advance();
  apply();
  calls.length = 0;
  expect(await billing.subscribe(annual)).toEqual(accepted);
  expect(notices).toEqual(["customer.updated", "customer.updated"]);
  expect(calls).toContain("GET /v1/subscriptions/sub_one");
  expect(await billing.subscribe(annual)).toEqual(accepted);
  expect(await observer.all(app.synza_subscription.orderBy("id"))).toEqual(
    assignments.map((row) => {
      if (row.id === source.id)
        return { ...source, billingInterval: "year", billingIntervalCount: 1 };
      if (row.id === selection.id) return { ...selection, phase: "closed" };
      return row;
    }),
  );
  expect(events).toMatchObject([
    { name: "customer.updated" },
    { name: "subscription.change_scheduled" },
    { name: "customer.updated" },
    {
      name: "subscription.cycle_changed",
      payload: {
        previousInterval: "month",
        previousIntervalCount: 3,
        assignment: { subscriptionId: source.id, interval: "year", intervalCount: 1 },
      },
    },
  ]);
  expect(await grants()).toEqual(before);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
  expect(
    await observer.all(app.synza_activity_log.where({ kind: "subscription.cycle_changed" })),
  ).toMatchObject([
    {
      subscriptionId: source.id,
      planVersionId: source.planVersionId,
      details: {
        previousInterval: source.billingInterval,
        previousIntervalCount: source.billingIntervalCount,
        interval: "year",
        intervalCount: 1,
      },
    },
  ]);
  expect(await observer.all(replaced)).toEqual(prior);
  // @lat: [[activity#Activity inspection]]
  const cycles = await billing.listActivity({
    customerId: "org",
    kind: "subscription.cycle_changed",
  });
  expect(cycles.data).toMatchObject([
    {
      payload: {
        previousInterval: "month",
        previousIntervalCount: 3,
        assignment: { subscriptionId: source.id, interval: "year", intervalCount: 1 },
      },
    },
  ]);
  // @lat: [[customer#Customer summaries]]
  const customer = await billing.getCustomer({ id: "org" });
  expect(customer?.subscriptions).toMatchObject([
    { planId: "plus", phase: "assigned", interval: "year", intervalCount: 1, scheduledFor: null },
  ]);
  expect((await billing.listCustomers()).data).toEqual([customer]);
  expect(notices).toEqual(["customer.updated", "customer.updated"]);
});

// @lat: [[stripe#Verification by operation]]
it.each(["active", "past_due"])(
  "verifies changed item identity and %s eligibility without retrieving the draft Invoice",
  async (status) => {
    const {
      billing,
      advance,
      apply,
      calls,
      event,
      observer,
      remote,
      schedule,
      grants,
      writes,
      invoice,
    } = await setup();
    const [original] = await observer.all(app.synza_stripe_subscription);
    const before = await grants();
    await billing.subscribe(annual);
    const [target] = await observer.all(future);
    advance();
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    apply(status);
    calls.length = 0;
    const send = (id: string) =>
      billing.handler(event("subscription_schedule.updated", schedule, id));
    if (status === "past_due") {
      expect((await send("evt_active")).status).toBe(503);
      expect(calls).toContain("GET /v1/subscriptions/sub_one");
      expect(await observer.all(future)).toEqual([target]);
      expect(await grants()).toEqual(before);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      remote.status = "active";
    }
    expect((await send("evt_active")).status).toBe(204);
    expect(await observer.all(current)).toMatchObject([{ id: target.id, billingInterval: "year" }]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
    const activated = await grants();
    expect(activated.filter((row) => row.subscriptionId !== target.id)).toEqual(before);
    expect(activated.filter((row) => row.subscriptionId === target.id)).toMatchObject([
      { limit: 200n, balance: 200n },
    ]);
    await billing.report(usage);
    expect((await send("evt_repeat")).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    expect(
      await observer.all(
        app.synza_activity_log.where({ kind: "subscription.replaced", subscriptionId: target.id }),
      ),
    ).toHaveLength(1);
    expect(calls.filter((call) => call.includes("/invoices/"))).toEqual([]);
    const after = await grants();
    expect(after).toEqual(
      activated.map((row) => (row.subscriptionId === target.id ? { ...row, balance: 199n } : row)),
    );
    expect((await billing.handler(event("invoice.paid", invoice, "evt_creation"))).status).toBe(
      204,
    );
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      {
        id: original.id,
        stripeStartInvoiceId: invoice.id,
        stripeCheckoutSessionId: original.stripeCheckoutSessionId,
        currentAssignmentId: target.id,
        stripeSubscriptionItemId: "si_changed",
        stripeReplacementInvoiceId: null,
      },
    ]);
    expect(await grants()).toEqual(after);
    expect(writes()).toEqual([]);
  },
);

// @lat: [[webhook#Supported events]]
it("does not apply a target from a Schedule event when the Subscription still has Go", async () => {
  const { billing, advance, calls, event, grants, observer, schedule, writes } = await setup();
  const before = await grants();
  await billing.subscribe(annual);
  const [target] = await observer.all(future);
  advance();
  const { start_date, end_date } = schedule.phases[1];
  const payload = { ...schedule, current_phase: { start_date, end_date } };
  calls.length = 0;
  await billing.handler(event("subscription_schedule.updated", payload));
  expect(calls).toContain("GET /v1/subscriptions/sub_one");
  expect(writes()).toEqual([]);
  expect(await observer.all(future)).toEqual([target]);
  expect(await grants()).toEqual(before);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
});

// @lat: [[subscription#Cancel and move to Free]]
it.each(["cancel", "free"])("replaces Change with %s and resumes the source", async (intent) => {
  const { billing, boundary, calls, grants, schedule, summary, writes, remote } = await setup();
  const before = await grants();
  await billing.subscribe(annual);
  calls.length = 0;
  if (intent === "free") {
    expect(await billing.subscribe({ ...go, planId: "free" })).toEqual(scheduled);
    expect(await summary()).toContainEqual(
      expect.objectContaining({ planId: "free", scheduledFor: new Date(boundary * 1000) }),
    );
  } else expect(await billing.cancel(go)).toEqual({ status: "scheduled" });
  expect(writes()).toEqual([edit]);
  expect(schedule.end_behavior).toBe("cancel");
  expect(schedule.phases).toHaveLength(1);
  expect(remote.cancel_at).toBe(boundary);
  expect(await billing.resume(go)).toEqual({ status: "accepted" });
  expect(remote.cancel_at).toBeNull();
  expect(await summary()).toMatchObject([{ planId: "go", cancellationScheduledFor: null }]);
  expect(await grants()).toEqual(before);
});

// @lat: [[subscription#Subscription command decisions#Assignment and future action]]
it("keeps End and Free on refusal, then replaces both without restoring renewal first", async () => {
  const { billing, boundary, control, calls, writes, notices, observer, grants, remote, schedule } =
    await setup();
  await billing.subscribe(annual);
  expect(await billing.subscribe({ ...go, planId: "free" })).toEqual(scheduled);
  const cutoff = new Date(boundary * 1000);
  const customer = await billing.getCustomer({ id: "org" });
  expect(customer?.subscriptions).toHaveLength(2);
  expect(customer?.subscriptions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ planId: "go", cancellationScheduledFor: cutoff }),
      expect.objectContaining({ planId: "free", phase: "scheduled", scheduledFor: cutoff }),
    ]),
  );
  const before = await grants();
  const activity = () => observer.all(app.synza_activity_log.orderBy("id"));
  const prior = await activity();
  calls.length = notices.length = 0;
  control.refuseEdit = true;
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(writes()).toEqual([edit]);
  expect(remote.cancel_at).toBe(boundary);
  expect(schedule.end_behavior).toBe("cancel");
  expect((await billing.listCustomers()).data).toEqual([customer]);
  expect(await activity()).toEqual(prior);
  expect(notices).toEqual([]);

  control.refuseEdit = false;
  expect(await billing.subscribe(annual)).toEqual(scheduled);
  expect(writes()).toEqual([edit, edit]);
  expect(remote.cancel_at).toBeNull();
  expect(schedule.end_behavior).toBe("release");
  const updated = await billing.getCustomer({ id: "org" });
  expect(updated?.subscriptions).toHaveLength(2);
  expect(updated?.subscriptions).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ planId: "go", phase: "assigned", cancellationScheduledFor: null }),
      expect.objectContaining({ planId: "plus", phase: "scheduled", scheduledFor: cutoff }),
    ]),
  );
  expect((await billing.listCustomers()).data).toEqual([updated]);
  expect(await grants()).toEqual(before);
  expect(notices).toEqual(["customer.updated"]);
  expect(
    (await activity())
      .filter((row) => !prior.some((old) => old.id === row.id))
      .map((row) => row.kind)
      .sort(),
  ).toEqual(["subscription.change_scheduled", "subscription.intent_cleared"]);
});

// @lat: [[subscription#Subscription command decisions]]
it("replaces Schedule-controlled End directly and withdraws the Change on Resume", async () => {
  const { billing, calls, writes, remote, schedule, summary } = await setup();
  await billing.subscribe(annual);
  await billing.cancel(go);
  calls.length = 0;
  expect(await billing.subscribe(annual)).toEqual(scheduled);
  expect(writes()).toEqual([edit]);
  expect(remote.cancel_at).toBeNull();
  expect(schedule.end_behavior).toBe("release");
  expect(await billing.resume(go)).toEqual({ status: "accepted" });
  expect(await summary()).toMatchObject([{ planId: "go", cancellationScheduledFor: null }]);
  expect(remote.schedule).toBe(schedule.id);
  expect(schedule.phases).toHaveLength(1);
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("recovers a lost Schedule creation response with the original key and parameters", async () => {
  const { billing, client, state, writes, schedule, remote, observer } = await setup();
  const transport = state.schedule;
  const keys: (string | undefined)[] = [];
  const bodies: string[] = [];
  client.on("request", (request: Stripe.RequestEvent) => {
    if (`${request.method} ${request.path}` === attach) keys.push(request.idempotency_key);
  });
  let created: Response | undefined;
  state.schedule = async (path, body) => {
    if (path !== "/v1/subscription_schedules") return transport(path, body);
    bodies.push(body.toString());
    if (created) return created;
    created = await transport(path, body);
    throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
  };

  expect(await billing.subscribe(annual)).toEqual(scheduled);
  const [target] = await observer.all(future);
  const key = `attach:${target.id}`;
  expect(keys).toEqual([key, key]);
  const expected = `from_subscription=${remote.id}`;
  expect(bodies).toEqual([expected, expected]);
  expect(writes()).toEqual([attach, attach, edit]);
  expect(schedule.phases[1].metadata.synza_subscription_id).toBe(target.id);
  expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
    { stripeSubscriptionScheduleId: schedule.id, pendingMutation: null },
  ]);
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("keeps a failed attachment reserved without replay on the next command", async () => {
  const { billing, state, writes, observer, notices } = await setup();
  state.schedule = async () => Response.json({ error: { type: "api_error" } }, { status: 503 });
  const unknown = { code: "OUTCOME_UNKNOWN" };
  await expect(billing.subscribe(annual)).rejects.toMatchObject(unknown);
  const [target] = await observer.all(app.synza_subscription.where({ phase: "pending" }));
  expect(writes()).toEqual([attach, attach]);
  await expect(billing.subscribe(annual)).rejects.toMatchObject(unknown);
  expect(writes()).toEqual([attach, attach]);
  expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
    { stripeSubscriptionScheduleId: null, pendingMutation: `attach:${target.id}` },
  ]);
  expect(await observer.all(future)).toEqual([]);
  expect(notices).toEqual([]);
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("preserves a matching Schedule reservation won during the Subscription read", async () => {
  const { billing, state, writes, observer, control, schedule } = await setup();
  control.loseEdit = true;
  let winner: unknown;
  state.beforeSubscription = async () => {
    state.beforeSubscription = async () => {};
    winner = await billing.subscribe(annual).catch((error: unknown) => error);
  };
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(winner).toMatchObject({ code: "OUTCOME_UNKNOWN" });
  const id = schedule.phases[1].metadata.synza_subscription_id;
  expect(await observer.all(app.synza_subscription.where({ phase: "pending" }))).toMatchObject([
    { id },
  ]);
  control.loseEdit = false;
  expect(await billing.subscribe(annual)).toEqual(scheduled);
  expect(await observer.all(future)).toMatchObject([{ id }]);
  expect(writes()).toEqual([attach, edit]);
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("recovers a lost phase edit without another write", async () => {
  const { billing, control, observer, writes, schedule } = await setup();
  control.loseEdit = true;
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  control.loseEdit = false;
  expect(await billing.subscribe(annual)).toEqual(scheduled);
  expect(writes()).toEqual([attach, edit]);
  expect(await observer.all(future)).toMatchObject([
    { id: schedule.phases[1].metadata.synza_subscription_id },
  ]);
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("keeps the Schedule edit pending when a closed connection retry reports a missing Price", async () => {
  const { billing, control, observer, writes, edits } = await setup("plus");
  control.beforeEdit = async () => {
    if (edits.length === 1)
      throw Object.assign(new Error("connection closed"), { code: "ECONNRESET" });
  };
  control.refuseEdit = true;
  await expect(billing.subscribe(quarterly)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(writes()).toEqual([attach, edit, edit]);
  const pending = await observer.all(app.synza_subscription.where({ phase: "pending" }));
  expect(pending).toMatchObject([{ timing: "periodEnd" }]);
  expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
    { pendingMutation: `schedule:${pending[0].id}` },
  ]);
});

// @lat: [[stripe#Subscription operations]]
it("keeps the confirmed target when Stripe refuses a replacement", async () => {
  const { billing, control, observer, writes, schedule } = await setup("plus");
  await billing.subscribe(quarterly);
  const before = await observer.all(future);
  control.refuseEdit = true;
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(writes()).toEqual([attach, edit, edit]);
  expect(schedule.phases[1].items[0].price).toBe("price_go");
  expect(await observer.all(future)).toEqual(before);
  expect(await billing.subscribe(quarterly)).toEqual(scheduled);
});

// @lat: [[stripe#Subscription operations]]
it.each(["unpaid", "past_due", "discount"])("checks %s before scheduling", async (condition) => {
  const { billing, remote, writes } = await setup();
  if (condition === "discount") remote.discounts.push("di_custom");
  else remote.status = condition;
  if (condition === "past_due") expect(await billing.subscribe(annual)).toEqual(scheduled);
  else {
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(writes()).toEqual([]);
  }
  expect((await billing.check(usage)).allowed).toBe(condition !== "unpaid");
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("prevents a competing downgrade while the cycle edit can still apply", async () => {
  const { billing, control, writes, schedule, observer } = await setup("plus");
  const [source] = await observer.all(current);
  const entered = gate();
  const resume = gate();
  control.beforeEdit = () => {
    control.beforeEdit = async () => {};
    entered.resolve();
    return resume.promise;
  };
  const first = billing.subscribe(annual);
  try {
    await Promise.race([entered.promise, first]);
    await expect(billing.subscribe(quarterly)).rejects.toMatchObject({ code: "CONFLICT" });
  } finally {
    resume.resolve();
    expect(await first).toEqual(scheduled);
  }
  expect(await observer.all(future)).toMatchObject([
    { id: schedule.phases[1].metadata.synza_subscription_id, sourceAssignmentId: source.id },
  ]);
  expect(writes()).toEqual([attach, edit]);
  expect(schedule.phases[1].items[0].price).toBe("price_annual");
});

// @lat: [[subscription#Change a Plan#Paid change admission]]
it.each(["trialing", "past_due"])("schedules but does not upgrade during %s", async (status) => {
  const { billing, boundary, remote, edits, writes, grants, notices, summary } = await setup();
  const before = await grants();
  remote.status = status;
  if (status === "trialing") remote.trial_end = boundary;
  await expect(billing.subscribe(plus)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(writes()).toEqual([]);
  expect(await billing.subscribe(annual)).toEqual(scheduled);
  expect(edits[0].get("phases[0][trial_end]")).toBe(
    status === "trialing" ? String(boundary) : null,
  );
  expect(await billing.subscribe(annual)).toEqual(scheduled);
  await expect(billing.subscribe(quarterly)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(writes()).toEqual([attach, edit]);
  expect(await summary()).toContainEqual(
    expect.objectContaining({
      phase: "scheduled",
      planId: "plus",
      scheduledFor: new Date(boundary * 1000),
    }),
  );
  expect(await grants()).toEqual(before);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  expect(notices).toEqual(["customer.updated"]);
});

// @lat: [[stripe#Subscription operations]]
it("does not attach when the end of the trial differs from the item boundary", async () => {
  const { billing, remote, boundary, writes } = await setup();
  Object.assign(remote, { status: "trialing", trial_end: boundary + 1 });
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(writes()).toEqual([]);
});

// @lat: [[subscription#Scheduled activation]]
it("requires positive application evidence after release and accepts it once", async () => {
  const { billing, advance, apply, observer, remote, schedule, event, calls } = await setup();
  await billing.subscribe(annual);
  const [target] = await observer.all(future);
  advance();
  remote.schedule = null;
  schedule.subscription = null;
  schedule.released_subscription = remote.id;
  schedule.status = "released";
  const send = () =>
    billing.handler(event("subscription_schedule.released", schedule, "evt_release"));
  expect((await send()).status).toBe(503);
  expect(await observer.all(future)).toEqual([target]);
  apply();
  expect((await send()).status).toBe(204);
  expect(await observer.all(current)).toMatchObject([{ id: target.id }]);
  calls.length = 0;
  expect((await send()).status).toBe(204);
  expect(calls).toEqual([]);
  const before = await observer.all(app.synza_entitlement.orderBy("id"));
  expect(
    (await billing.handler(event("subscription_schedule.released", schedule, "evt_late"))).status,
  ).toBe(204);
  expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(before);
  expect(await observer.all(current)).toMatchObject([{ id: target.id }]);
  expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("keeps a pending withdrawal until the Schedule proves removal", async () => {
  const { billing, control, observer, remote, schedule, event, writes } = await setup();
  await billing.subscribe(annual);
  const previous = await observer.all(future);
  const phases = schedule.phases;
  control.loseEdit = true;
  await expect(billing.resume(go)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  const edited = schedule.phases;
  schedule.phases = phases;
  remote.status = "unpaid";
  expect(
    (await billing.handler(event("customer.subscription.updated", remote, "evt_unpaid"))).status,
  ).toBe(500);
  expect((await billing.check(usage)).allowed).toBe(false);
  expect(await observer.all(future)).toEqual(previous);
  schedule.phases = edited;
  expect(await billing.resume(go)).toEqual({ status: "accepted" });
  expect(await observer.all(future)).toEqual([]);
  expect(writes()).toEqual([attach, edit, edit]);
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
it.each(["past_due", "unpaid", "active"])(
  "orders scheduled activation against a competing %s delivery",
  async (status) => {
    const { billing, state, event, remote, observer, apply, advance, grants, writes, notices } =
      await setup();
    await billing.subscribe(annual);
    const before = await grants();
    const [target] = await observer.all(future);
    advance();
    apply();
    notices.length = 0;
    const deliver = () => billing.handler(event("customer.subscription.updated", remote));
    let response: number | undefined;
    state.beforeSubscription = async () => {
      state.beforeSubscription = async () => {};
      remote.status = status;
      response = (await deliver()).status;
      if (status === "active") await billing.report(usage);
    };
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    if (status === "active") {
      expect(response).toBe(204);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    } else {
      expect(response).toBe(503);
      expect(await observer.all(future)).toEqual([target]);
      expect(await grants()).toEqual(before);
      expect((await billing.check(usage)).allowed).toBe(status === "past_due");
      expect(notices).toEqual(status === "unpaid" ? ["customer.updated"] : []);
      remote.status = "active";
      expect((await deliver()).status).toBe(204);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
    }
    expect(await observer.all(current)).toMatchObject([{ id: target.id }]);
    expect(
      await observer.all(
        app.synza_activity_log.where({
          kind: "subscription.replaced",
          subscriptionId: target.id,
        }),
      ),
    ).toHaveLength(1);
    expect(writes()).toEqual([attach, edit]);
  },
);

// @lat: [[stripe#Subscription operations]]
it("keeps authenticated attachment without editing after an independent restriction", async () => {
  const { billing, state, event, remote, schedule, writes, observer, notices, grants } =
    await setup();
  const before = await grants();
  const transport = state.schedule;
  const delivery = () => billing.handler(event("customer.subscription.updated", remote));
  let status: number | undefined;
  state.schedule = async (path, body) => {
    const result = await transport(path, body);
    if (path === "/v1/subscription_schedules") {
      remote.status = "unpaid";
      status = (await delivery()).status;
    }
    return result;
  };
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(status).toBe(500);
  // @lat: [[webhookProcessing#Failure and continuation]]
  expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
    { status: "failed", processedAt: null, lastFailureCode: "ATTRIBUTION" },
  ]);
  expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
    { stripeSubscriptionScheduleId: schedule.id, pendingMutation: null, status: "unpaid" },
  ]);
  expect(await observer.all(future)).toEqual([]);
  expect((await billing.check(usage)).allowed).toBe(false);
  expect(notices).toEqual(["customer.updated"]);
  expect(writes()).toEqual([attach]);
  remote.status = "active";
  expect((await delivery()).status).toBe(204);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  expect(await billing.subscribe(annual)).toEqual(scheduled);
  expect(await grants()).toEqual(before);
  expect(writes()).toEqual([attach, edit]);
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
it("rejects the attachment response after termination replaces the source", async () => {
  const { billing, observer, state, event, remote, writes, notices } = await setup();
  const transport = state.schedule;
  let status: number | undefined;
  state.schedule = async (path, body) => {
    const response = await transport(path, body);
    if (path === "/v1/subscription_schedules") {
      remote.status = "canceled";
      status = (await billing.handler(event("customer.subscription.deleted", remote))).status;
    }
    return response;
  };
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(status).toBe(204);
  expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
    { stripeSubscriptionScheduleId: null, pendingMutation: null, status: "canceled" },
  ]);
  expect(await observer.all(current)).toMatchObject([{ billingInterval: null }]);
  expect(await observer.all(future)).toEqual([]);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
  expect(notices).toEqual(["customer.updated"]);
  expect(writes()).toEqual([attach]);
});

// @lat: [[subscription#Change a Plan#Paid change admission]]
it.each(["active", "past_due"])(
  "retains valid attachment admission after a %s delivery",
  async (observed) => {
    const { billing, state, event, remote, writes } = await setup();
    const transport = state.schedule;
    let status: number | undefined;
    const delivery = () =>
      billing.handler(event("customer.subscription.updated", remote, "evt_attaching"));
    state.schedule = async (path, body) => {
      const result = await transport(path, body);
      if (path === "/v1/subscription_schedules") {
        remote.status = observed;
        status = (await delivery()).status;
      }
      return result;
    };
    expect(await billing.subscribe(annual)).toEqual(scheduled);
    expect(status).toBeGreaterThanOrEqual(500);
    expect((await delivery()).status).toBe(204);
    expect(writes()).toEqual([attach, edit]);
  },
);

// @lat: [[subscription#Scheduled activation]]
it("restores a restricted cycle assignment once when its target becomes eligible", async () => {
  const { billing, observer, advance, apply, remote, event, grants } = await setup("plus");
  await billing.subscribe(annual);
  const before = await grants();
  advance();
  apply("unpaid");
  const deliver = (key: string) =>
    billing.handler(event("customer.subscription.updated", remote, key));
  expect((await deliver("evt_stop")).status).toBe(503);
  expect((await billing.check(usage)).allowed).toBe(false);
  remote.status = "active";
  expect((await deliver("evt_restore")).status).toBe(204);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
  expect(await grants()).toEqual(before);
  expect(
    await observer.all(app.synza_activity_log.where({ kind: "subscription.eligibility_changed" })),
  ).toHaveLength(2);
});

// @lat: [[storage#Jazz transaction acceptance]]
it.effect(
  "rolls back supersession and Fresh grants independently without another Schedule edit",
  () =>
    Effect.gen(function* () {
      const db = yield* memoryDatabase({ app, permissions });
      const f = checkout();
      const { apply, boundary, edits } = simulateSchedule(f);
      yield* TestClock.setTime((boundary - 600) * 1000);
      f.item.price.id = "price_plus";
      const catalog = prepareCatalog([...f.options.plans, plusPlan], "usd");
      const ctx = authorityContext(db, catalog, f.options);
      yield* syncCatalog(ctx);
      yield* upsertCustomer(ctx, { id: "org", upsertProviderCustomer: true });
      yield* subscribe(ctx, plus);
      yield* report(ctx, usage);
      yield* subscribe(ctx, annual);
      const before = yield* db.all(future);
      const activity = app.synza_activity_log.orderBy("id");
      const initial = yield* db.all(activity);
      const failed = authorityContext(
        {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body(tx).pipe(
                Effect.tap(() =>
                  edits.length === 2
                    ? Effect.fail(
                        new JazzError({
                          operation: "serializableTransaction",
                          cause: "intent rollback",
                        }),
                      )
                    : Effect.void,
                ),
              ),
            ),
        },
        catalog,
        f.options,
      );
      assert.strictEqual(
        (yield* Effect.flip(subscribe(failed, quarterly)))._tag,
        "AcceptanceUnknown",
      );
      assert.deepStrictEqual(yield* db.all(future), before);
      assert.deepStrictEqual(yield* db.all(activity), initial);
      assert.deepStrictEqual(yield* subscribe(ctx, quarterly), scheduled);
      const [target] = yield* db.all(future);
      assert.strictEqual(target.billingInterval, "month");
      const rows = app.synza_subscription.orderBy("id");
      const subscriptions = yield* db.all(rows);
      const bindings = yield* db.all(app.synza_stripe_subscription);
      const confirmed = yield* db.all(activity);
      const [{ id: _id, ...copy }] = yield* db.all(app.synza_plan_feature.where({ limit: 100n }));
      const duplicate = yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_plan_feature, copy),
      );
      apply();
      yield* TestClock.setTime((boundary + 1) * 1000);
      assert.strictEqual((yield* Effect.flip(subscribe(ctx, quarterly)))._tag, "InvalidGrant");
      assert.deepStrictEqual(yield* db.all(rows), subscriptions);
      assert.deepStrictEqual(yield* db.all(app.synza_stripe_subscription), bindings);
      assert.deepStrictEqual(yield* db.all(activity), confirmed);
      assert.deepStrictEqual((yield* check(ctx, usage)).balance, { remaining: 199n });
      yield* db.serializableTransaction((tx) => tx.delete(app.synza_plan_feature, duplicate.id));
      assert.deepStrictEqual(yield* subscribe(ctx, quarterly), accepted);
      assert.deepStrictEqual((yield* check(ctx, usage)).balance, { remaining: 100n });
      assert.lengthOf(edits, 2);
    }),
);

// @lat: [[subscription#Renewal and payment failure]]
it.each(["before", "response", "retry", "before and response"])(
  "keeps access loss on failed End verification: %s",
  async (stage) => {
    const { billing, remote, schedule, control, observer, grants, notices } = await setup();
    await billing.subscribe(annual);
    const before = await grants();
    const previous = await observer.all(future);
    notices.length = 0;
    if (stage === "retry") {
      const phases = schedule.phases;
      control.loseEdit = true;
      await expect(billing.resume(go)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      schedule.phases = phases;
      remote.status = "unpaid";
    } else if (stage === "before") {
      remote.status = "paused";
      schedule.phases[1].metadata = {};
    } else {
      if (stage === "before and response") remote.status = "unpaid";
      control.beforeEdit = async () => {
        remote.status = "unpaid";
        remote.discounts.push("di_custom");
      };
    }
    await expect(stage === "retry" ? billing.resume(go) : billing.cancel(go)).rejects.toMatchObject(
      { code: "OUTCOME_UNKNOWN" },
    );
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(await observer.all(future)).toEqual(previous);
    expect(await grants()).toEqual(before);
    expect(notices).toEqual(["customer.updated"]);
  },
);

// @lat: [[subscription#Scheduled activation]]
it.each(["command", "delivery"])(
  "preserves confirmed Free on unresolved replacement: %s",
  async (path) => {
    const { billing, control, remote, schedule, event, observer, boundary, writes } = await setup();
    await billing.subscribe(annual);
    await billing.subscribe({ ...go, planId: "free" });
    const [selected] = await observer.all(future);
    control.loseEdit = true;
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    remote.status = "unpaid";
    schedule.phases[1].metadata = {};
    if (path === "command")
      await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    else
      expect(
        (await billing.handler(event("customer.subscription.updated", remote))).status,
      ).toBeGreaterThanOrEqual(500);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(await observer.all(future)).toEqual([selected]);
    expect(await observer.all(current)).toMatchObject([
      { accessEndsAt: new Date(boundary * 1000) },
    ]);
    remote.status = "canceled";
    expect((await billing.handler(event("customer.subscription.deleted", remote))).status).toBe(
      204,
    );
    expect(await observer.all(current)).toMatchObject([
      { id: selected.id, planVersionId: selected.planVersionId },
    ]);
    expect(writes()).toEqual([attach, edit, edit, edit]);
  },
);

// @lat: [[stripe#Subscription operations]]
it.each(["Cancel", "selection", "delivery"])(
  "reconciles release without a Schedule event: %s",
  async (path) => {
    const { billing, remote, event, advance, boundary, item, calls, writes, observer } =
      await setup();
    await billing.subscribe(annual);
    await billing.resume(go);
    remote.schedule = null;
    advance();
    item.current_period_start = boundary;
    item.current_period_end += 90 * 86400;
    calls.length = 0;
    if (path === "delivery") {
      expect((await billing.handler(event("customer.subscription.updated", remote))).status).toBe(
        204,
      );
      expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
        { stripeSubscriptionScheduleId: null },
      ]);
    }
    if (path === "selection") {
      expect(await billing.subscribe(annual)).toEqual(scheduled);
      expect(writes()).toEqual([attach, `${attach}/sub_sched_next`]);
    } else {
      expect(await billing.cancel(go)).toEqual({ status: "scheduled" });
      expect(writes()).toEqual(["POST /v1/subscriptions/sub_one"]);
    }
  },
);

// @lat: [[subscription#Scheduled activation]]
it("keeps the receipt retryable when the boundary passes without application", async () => {
  const { billing, advance, remote, event, apply, observer, grants } = await setup();
  await billing.subscribe(annual);
  const before = await grants();
  const [target] = await observer.all(future);
  advance();
  const send = () => billing.handler(event("customer.subscription.updated", remote));
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect((await send()).status).toBe(503);
  expect(await grants()).toEqual(before);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  apply();
  expect((await send()).status).toBe(204);
  expect(await observer.all(current)).toMatchObject([{ id: target.id }]);
});

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it("confirms a lost withdrawal by delivery once without another edit", async () => {
  const { billing, remote, event, observer, control, writes, notices, grants, calls } =
    await setup();
  await billing.subscribe(annual);
  const [target] = await observer.all(future);
  const source = await observer.all(current);
  const before = await grants();
  notices.length = 0;
  control.loseEdit = true;
  await expect(billing.resume(go)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(await observer.all(future)).toEqual([target]);
  expect(notices).toEqual([]);
  const send = () => billing.handler(event("customer.subscription.updated", remote, "evt_clear"));
  expect((await send()).status).toBe(204);
  expect(writes()).toEqual([attach, edit, edit]);
  calls.length = 0;
  expect((await send()).status).toBe(204);
  expect(calls).toEqual([]);
  expect(notices).toEqual(["customer.updated"]);
  expect(await observer.all(future)).toEqual([]);
  expect(await observer.all(app.synza_subscription.where({ id: target.id }))).toMatchObject([
    { phase: "closed" },
  ]);
  expect(await observer.all(current)).toEqual(source);
  expect(await grants()).toEqual(before);
});

// @lat: [[stripe#Subscription operations]]
it("does not mistake target application on the same item for a lost withdrawal", async () => {
  const { billing, advance, remote, event, apply, observer, item, control, schedule, writes } =
    await setup();
  await billing.subscribe(annual);
  const target = await observer.all(future);
  const phases = schedule.phases;
  control.loseEdit = true;
  await expect(billing.resume(go)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  schedule.phases = phases;
  const original = item.id;
  advance();
  apply();
  item.id = original;
  expect(
    (await billing.handler(event("customer.subscription.updated", remote))).status,
  ).toBeGreaterThanOrEqual(500);
  await expect(billing.resume(go)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(await observer.all(future)).toEqual(target);
  expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  expect(writes()).toEqual([attach, edit, edit]);
});

// @lat: [[subscription#Scheduled activation]]
it("keeps verified loss when late application conflicts with a cutoff", async () => {
  const { billing, control, remote, advance, apply, boundary, observer } = await setup();
  control.loseEdit = true;
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  advance();
  apply("unpaid");
  remote.cancel_at = boundary + 3600;
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect((await billing.check(usage)).allowed).toBe(false);
  expect(await observer.all(current)).toMatchObject([
    { accessEndsAt: new Date(remote.cancel_at * 1000) },
  ]);
});

// @lat: [[subscription#Scheduled activation]]
it.each(["resume", "recover", "terminate", "detached", "lost"])(
  "stops renewal without withdrawing applied past_due terms: %s",
  async (path) => {
    const {
      billing,
      advance,
      remote,
      event,
      apply,
      observer,
      item,
      control,
      grants,
      writes,
      boundary,
    } = await setup();
    await billing.subscribe(annual);
    const [target] = await observer.all(future);
    const before = await grants();
    advance();
    apply("past_due");
    if (path === "detached") remote.schedule = null;
    await expect(billing.resume(go)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(billing.subscribe({ ...go, planId: "free" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(billing.subscribe(plus)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(writes()).toEqual([attach, edit]);
    expect(await observer.all(future)).toEqual([target]);
    expect(await grants()).toEqual(before);
    if (path === "lost") {
      control.loseEdit = true;
      await expect(billing.cancel(go)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      control.loseEdit = false;
      expect(
        (await billing.handler(event("customer.subscription.updated", remote, "evt_end"))).status,
      ).toBeGreaterThanOrEqual(500);
    }
    expect(await billing.cancel(go)).toEqual({ status: "scheduled" });
    expect(remote.cancel_at).toBe(item.current_period_end);
    expect(await observer.all(current)).toMatchObject([
      { accessEndsAt: new Date(item.current_period_end * 1000) },
    ]);
    expect(writes()).toHaveLength(3);
    // @lat: [[customer#Customer summaries]]
    const scheduledTarget = expect.objectContaining({
      phase: "scheduled",
      planId: "plus",
      scheduledFor: new Date(boundary * 1000),
    });
    const ended = await billing.getCustomer({ id: "org" });
    expect(ended?.subscriptions).toHaveLength(2);
    expect(ended?.subscriptions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: "assigned",
          planId: "go",
          cancellationScheduledFor: new Date(item.current_period_end * 1000),
        }),
        scheduledTarget,
      ]),
    );
    expect((await billing.listCustomers()).data).toEqual([ended]);
    if (path === "resume" || path === "detached") {
      expect(await billing.resume(go)).toEqual({ status: "accepted" });
      expect(remote.cancel_at).toBeNull();
      expect(await observer.all(current)).toMatchObject([{ accessEndsAt: null }]);
      const resumed = await billing.getCustomer({ id: "org" });
      expect(resumed?.subscriptions).toHaveLength(2);
      expect(resumed?.subscriptions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            phase: "assigned",
            planId: "go",
            cancellationScheduledFor: null,
          }),
          scheduledTarget,
        ]),
      );
      expect((await billing.listCustomers()).data).toEqual([resumed]);
    }
    expect(await observer.all(future)).toEqual([target]);
    expect(await grants()).toEqual(before);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    if (path === "terminate") {
      remote.status = "canceled";
      expect((await billing.handler(event("customer.subscription.deleted", remote))).status).toBe(
        204,
      );
      expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
        { planId: "free", phase: "assigned" },
      ]);
      expect(await observer.all(future)).toEqual([]);
      return;
    }
    vi.setSystemTime((boundary + 3600) * 1000);
    remote.status = "active";
    expect(
      (await billing.handler(event("customer.subscription.updated", remote, "evt_recover"))).status,
    ).toBe(204);
    expect(await observer.all(current)).toMatchObject([
      {
        id: target.id,
        activatedAt: new Date((boundary + 3600) * 1000),
        accessEndsAt: remote.cancel_at ? new Date(remote.cancel_at * 1000) : null,
      },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
  },
);

// @lat: [[boundaries#Failures and diagnostics]]
it.effect.each(["verification", "acceptance"] as const)(
  "keeps Cancel %s and recovery failures",
  (stage) =>
    Effect.gen(function* () {
      const db = yield* memoryDatabase({ app, permissions });
      const f = checkout();
      const { control, remote, boundary, edits } = simulateSchedule(f);
      yield* TestClock.setTime((boundary - 600) * 1000);
      const catalog = prepareCatalog([...f.options.plans, plusPlan], "usd");
      const ctx = authorityContext(db, catalog, f.options);
      yield* syncCatalog(ctx);
      yield* upsertCustomer(ctx, { id: "org", upsertProviderCustomer: true });
      yield* subscribe(ctx, quarterly);
      yield* subscribe(ctx, annual);
      remote.status = "unpaid";
      control.beforeEdit = async () => {
        if (stage === "verification") remote.items.data[0].quantity = 2;
      };
      const recovery = new JazzError({ operation: "update", cause: "restriction rejected" });
      const primary = new JazzError({ operation: "update", cause: "End rejected" });
      let rejected = 0;
      const failed = authorityContext(
        {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: (table, id, values) => {
                  if (edits.length === 2 && Object.is(table, app.synza_stripe_subscription)) {
                    rejected++;
                    if (stage === "acceptance" && rejected === 1) return Effect.fail(primary);
                    return Effect.fail(recovery);
                  }
                  return tx.update(table, id, values);
                },
              }),
            ),
        },
        catalog,
        f.options,
      );
      const notices: string[] = [];
      failed.on = {
        "*": ({ event }) => {
          notices.push(event.name);
        },
      };
      const exit = yield* Effect.exit(cancel(failed, go));
      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isSuccess(exit)) return;
      assert.lengthOf(edits, 2);
      assert.strictEqual(rejected, stage === "acceptance" ? 2 : 1);
      assert.isFalse((yield* check(ctx, usage)).allowed);
      assert.deepStrictEqual(notices, ["customer.updated", "subscription.eligibility_changed"]);
      const errors = exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error);
      assert.lengthOf(errors, 2);
      if (stage === "verification") assert.strictEqual(errors[0]._tag, "SubscriptionUnknown");
      else assert.strictEqual(errors[0], primary);
      assert.strictEqual(errors[1], recovery);
    }),
);

// @lat: [[subscription#Scheduled activation]]
it("Cancel confirms a lost edit without granting the applied active target", async () => {
  const { billing, control, advance, apply, schedule, observer, grants, writes, remote } =
    await setup();
  const [source] = await observer.all(current);
  const before = await grants();
  control.loseEdit = true;
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  control.loseEdit = false;
  const id = schedule.phases[1].metadata.synza_subscription_id;
  advance();
  apply();
  expect(remote.status).toBe("active");
  expect(await billing.cancel(go)).toEqual({ status: "scheduled" });
  expect(remote.cancel_at).toBeGreaterThan(0);
  const accessEndsAt = new Date(remote.cancel_at! * 1000);
  expect(await observer.all(current)).toEqual([{ ...source, accessEndsAt }]);
  expect(await observer.all(future)).toMatchObject([{ id, activatedAt: null }]);
  expect(await grants()).toEqual(before);
  expect(await billing.subscribe(annual)).toEqual(accepted);
  expect(await observer.all(current)).toMatchObject([{ id, accessEndsAt }]);
  expect(writes()).toEqual([attach, edit, edit]);
});

// @lat: [[subscription#Scheduled activation]]
it("verifies a lost paid edit before Cancel and retains the applied target", async () => {
  const { billing, control, remote, advance, apply, schedule, observer, writes, notices } =
    await setup();
  control.loseEdit = true;
  await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  control.loseEdit = false;
  const id = schedule.phases[1].metadata.synza_subscription_id;
  await expect(billing.cancel(go)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(writes()).toEqual([attach, edit]);
  advance();
  apply("past_due");
  expect(await billing.cancel(go)).toEqual({ status: "scheduled" });
  expect(notices).toEqual(["customer.updated"]);
  expect(await observer.all(future)).toMatchObject([{ id }]);
  expect(writes()).toEqual([attach, edit, edit]);
  remote.status = "active";
  expect(await billing.subscribe(annual)).toEqual(accepted);
  expect(await observer.all(current)).toMatchObject([
    { id, accessEndsAt: new Date(remote.cancel_at! * 1000) },
  ]);
});

// @lat: [[subscription#Scheduled activation]]
it("does not clear a confirmed End when the applied Schedule still cancels renewal", async () => {
  const { billing, advance, apply, remote, observer, item, event, grants } = await setup();
  await billing.subscribe(annual);
  const [target] = await observer.all(future);
  const before = await grants();
  advance();
  apply("past_due");
  await billing.cancel(go);
  remote.status = "active";
  remote.cancel_at = null;
  const deliver = () => billing.handler(event("customer.subscription.updated", remote));
  expect((await deliver()).status).toBe(503);
  expect(await observer.all(future)).toEqual([target]);
  expect(await grants()).toEqual(before);
  const accessEndsAt = new Date(item.current_period_end * 1000);
  expect(await observer.all(current)).toMatchObject([{ accessEndsAt }]);
  remote.cancel_at = item.current_period_end;
  expect((await deliver()).status).toBe(204);
  expect(await observer.all(current)).toMatchObject([{ id: target.id, accessEndsAt }]);
});

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
it("refreshes a period-end cutoff from the applied item after release", async () => {
  const { billing, advance, apply, remote, observer, item, event } = await setup();
  await billing.subscribe(annual);
  const [target] = await observer.all(future);
  advance();
  apply("past_due");
  remote.schedule = null;
  await billing.cancel(go);
  remote.status = "active";
  remote.cancel_at = null;
  remote.cancel_at_period_end = true;
  expect((await billing.handler(event("customer.subscription.updated", remote))).status).toBe(204);
  expect(await observer.all(current)).toMatchObject([
    { id: target.id, accessEndsAt: new Date(item.current_period_end * 1000) },
  ]);
});

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((open) => {
    resolve = open;
  });
  return { promise, resolve };
}

// @lat: [[stripe#Subscription operations]]
it("keeps the Free successor when the controlling Schedule contradicts clearance", async () => {
  const { billing, remote, schedule, event, summary, writes, observer } = await setup();
  await billing.subscribe(annual);
  await billing.subscribe({ ...go, planId: "free" });
  const before = await summary();
  const mutations = writes();
  expect(schedule.end_behavior).toBe("cancel");
  expect(before).toContainEqual(expect.objectContaining({ planId: "free", phase: "scheduled" }));
  remote.cancel_at = null;
  remote.cancel_at_period_end = false;
  const send = () => billing.handler(event("customer.subscription.updated", remote));
  expect((await send()).status).toBe(500);
  // @lat: [[webhookProcessing#Failure and continuation]]
  expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
    { status: "failed", processedAt: null, lastFailureCode: "INVALID_EVIDENCE" },
  ]);
  expect(await summary()).toEqual(before);
  schedule.end_behavior = "release";
  expect((await send()).status).toBe(204);
  expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
    { status: "processed", attemptCount: 2, lastFailureCode: null },
  ]);
  expect(await summary()).toMatchObject([{ planId: "go", cancellationScheduledFor: null }]);
  expect(writes()).toEqual(mutations);
});

// @lat: [[webhookProcessing#Failure and continuation]]
it.each(["Change", "Resume"])(
  "records a failed Schedule read during %s and restricts access independently",
  async (action) => {
    const { billing, state, control, remote, observer, calls, event } = await setup();
    await billing.subscribe(annual);
    const before = await observer.all(future);
    if (action === "Resume") {
      control.loseEdit = true;
      await expect(billing.resume(go)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    }
    remote.status = "unpaid";
    const retrieve = state.schedule;
    state.schedule = async () =>
      Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    const send = () => billing.handler(event("customer.subscription.updated", remote));
    calls.length = 0;
    expect((await send()).ok).toBe(false);
    expect(calls).toEqual([
      "GET /v1/subscriptions/sub_one",
      "GET /v1/subscription_schedules/sub_sched_one",
    ]);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(await observer.all(future)).toEqual(before);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", lastFailureCode: "PROVIDER_READ" },
    ]);
    state.schedule = retrieve;
    expect((await send()).status).toBe(204);
    expect(await observer.all(future)).toEqual(action === "Resume" ? [] : before);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "processed", attemptCount: 2, lastFailureCode: null },
    ]);
  },
);

// @lat: [[webhookProcessing#Failure and continuation]]
it.each([
  { action: "Change", phases: undefined, code: "INVALID_EVIDENCE" },
  { action: "Resume", phases: undefined, code: "INVALID_EVIDENCE" },
  { action: "Resume", phases: [], code: "INVALID_EVIDENCE" },
  { action: "Resume", phases: [{}], code: "INVALID_EVIDENCE" },
  { action: "Resume", phases: [null], code: "INVALID_EVIDENCE" },
  { action: "Resume", phases: [{}], customer: "cus_other", code: "ATTRIBUTION" },
  { action: "Resume", phases: undefined, customer: "cus_other", code: "ATTRIBUTION" },
])("classifies $action Schedule evidence: %j", async ({ action, phases, customer, code }) => {
  const { billing, state, control, remote, schedule, observer, calls, event } = await setup();
  await billing.subscribe(annual);
  if (action === "Resume") {
    control.loseEdit = true;
    await expect(billing.resume(go)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
  }
  const before = await observer.all(future);
  const retrieve = state.schedule;
  state.schedule = async () =>
    Response.json({ ...schedule, phases, customer: customer ?? schedule.customer });
  calls.length = 0;
  const send = () => billing.handler(event("customer.subscription.updated", remote));
  expect((await send()).ok).toBe(false);
  expect(calls).toEqual([
    "GET /v1/subscriptions/sub_one",
    "GET /v1/subscription_schedules/sub_sched_one",
  ]);
  expect(await observer.all(future)).toEqual(before);
  expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
    { status: "failed", lastFailureCode: code, processedAt: null },
  ]);
  state.schedule = retrieve;
  expect((await send()).status).toBe(204);
  expect(await observer.all(future)).toEqual(action === "Resume" ? [] : before);
  expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
    { status: "processed", attemptCount: 2, lastFailureCode: null },
  ]);
});

// @lat: [[boundaries#Failures and diagnostics]]
it("retains the private Schedule conflict when End response validation fails", async () => {
  const { billing, remote, control, writes, observer } = await setup();
  await billing.subscribe(annual);
  const before = await observer.all(future);
  control.beforeEdit = async () => {
    remote.discounts = ["di_external"];
    remote.status = "unpaid";
  };
  const error = await billing.cancel(go).catch((failure: unknown) => failure);
  expect(error).toMatchObject({ code: "OUTCOME_UNKNOWN" });
  expect(writes()).toEqual([attach, edit, edit]);
  expect((await billing.check(usage)).allowed).toBe(false);
  expect(await observer.all(future)).toEqual(before);
  expect(privateCause(privateCause(error))).toMatchObject({ _tag: "SubscriptionConflict" });
});

function privateCause(value: unknown) {
  if (!Predicate.hasProperty(value, "cause") || !Redacted.isRedacted(value.cause))
    throw Error("Missing private cause");
  return Redacted.value(value.cause);
}

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.each(["Change", "Resume"])(
  "keeps %s uncertain when its Schedule cannot be read",
  async (action) => {
    const { billing, control, state, calls, remote } = await setup();
    if (action === "Resume") await billing.subscribe(annual);
    const command = () => (action === "Resume" ? billing.resume(go) : billing.subscribe(annual));
    control.loseEdit = true;
    await expect(command()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    remote.status = "unpaid";
    state.schedule = async () =>
      Response.json({ error: { type: "invalid_request_error" } }, { status: 400 });
    calls.length = 0;
    await expect(command()).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(calls).toEqual([
      "GET /v1/subscriptions/sub_one",
      "GET /v1/subscription_schedules/sub_sched_one",
    ]);
    expect((await billing.check(usage)).allowed).toBe(false);
  },
);
