import { assert, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory } from "jazz-tools/backend";
import { JazzError } from "jazz-tools/effect";
import { vi } from "vitest";

import { createSynza } from "synza";
import { plan } from "synza/catalog";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { syncCatalog } from "../../../synza/src/catalog/publication.ts";
import { prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { upsertCustomer } from "../../../synza/src/customer/operations.ts";
import { report, check } from "../../../synza/src/entitlement/usage.ts";
import { subscribe } from "../../../synza/src/subscription/operations.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import {
  accepted,
  authorityContext,
  checkout,
  input,
  plus,
  setupPlanChange,
  simulateReplacement,
  usage,
} from "../api/checkout.ts";

const source = { customerId: "org", planId: "go" } as const;
const direct = { ...source, intervalCount: 3 };
const target = { ...direct, planId: "plus", interval: "month" } as const;
const post = "POST /v1/subscriptions/sub_one";
const pending = { status: "pending", paymentUrl: null };

// @lat: [[stripe#Operation identity and correlation]]
it.each(["subscribe", "cancel"])(
  "preserves the unpaid restriction when %s cannot accept a disputed adjustment",
  async (command) => {
    const fixture = await setup();
    const { billing, apply, adjustment, remote, calls, notices, close } = fixture;
    try {
      await billing.subscribe(target);
      const repair = await fixture.claimInvoice("stripeReplacementInvoiceId", adjustment.id);
      const before = await fixture.subscriptionState();
      calls.length = notices.length = 0;
      apply();
      remote.status = "unpaid";
      await expect(
        command === "subscribe" ? billing.subscribe(target) : billing.cancel(source),
      ).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(notices).toEqual(["customer.updated"]);
      // Restriction can change eligibility and the observation revision, not ownership.
      const restricted = await fixture.subscriptionState();
      expect(restricted.assignments).toMatchObject(
        before.assignments.map(({ id, phase }) => ({ id, phase })),
      );
      expect(restricted.bindings).toMatchObject(
        before.bindings.map(({ id, currentAssignmentId, stripeReplacementInvoiceId }) => ({
          id,
          currentAssignmentId,
          stripeReplacementInvoiceId,
        })),
      );
      expect(restricted.grants).toEqual(before.grants);
      remote.status = "active";
      await repair();
      expect(await billing.subscribe(target)).toEqual(accepted);
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.each(["command", "webhook"])(
  "rejects unapproved End clearance on a settled past_due Upgrade via %s",
  async (path) => {
    const { billing, remote, item, apply, event, observer, close } = await setup();
    try {
      await billing.subscribe(target);
      expect(await billing.cancel(source)).toEqual({ status: "scheduled" });
      const cutoff = new Date(item.current_period_end * 1000);
      const sourceId = remote.metadata.synza_subscription_id;
      apply();
      remote.status = "past_due";
      remote.cancel_at = null;
      remote.cancel_at_period_end = false;

      if (path === "command") {
        await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      } else {
        const delivery = event("customer.subscription.pending_update_applied", remote);
        expect((await billing.handler(delivery)).ok).toBe(false);
        expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
          { status: "failed", processedAt: null },
        ]);
      }
      expect(await observer.all(app.synza_subscription.where({ id: sourceId }))).toMatchObject([
        { phase: "accepted", accessEndsAt: cutoff, endedAt: null },
      ]);
    } finally {
      await close();
    }
  },
);

// @lat: [[activity#Acceptance scenarios]]
it("records Resume clearance when one delivery also accepts the paid Upgrade", async () => {
  const { billing, remote, item, apply, state, observer, event, close, events } = await setup();
  try {
    await billing.subscribe(target);
    await billing.cancel(source);
    const sourceId = remote.metadata.synza_subscription_id;
    const cutoff = new Date(item.current_period_end * 1000);
    const update = state.update;
    state.update = async (body) => {
      await update(body);
      return Response.json({});
    };
    await expect(billing.resume(source)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(remote.cancel_at).toBeNull();
    apply();
    events.length = 0;
    const send = () =>
      billing.handler(event("customer.subscription.pending_update_applied", remote));
    expect((await send()).status).toBe(204);
    expect((await send()).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
    const history = await observer.all(app.synza_activity_log);
    const clearances = history.filter((row) => row.kind === "subscription.intent_cleared");
    expect(clearances).toMatchObject([
      { subscriptionId: sourceId, details: { cutoff: cutoff.toISOString() } },
    ]);
    const replacements = history.filter(
      (row) =>
        row.kind === "subscription.replaced" &&
        row.subscriptionId === remote.metadata.synza_subscription_id,
    );
    expect(replacements).toMatchObject([
      {
        subscriptionId: remote.metadata.synza_subscription_id,
        details: { sourceAssignmentId: sourceId },
      },
    ]);
    // @lat: [[activity#Activity inspection]]
    const sourceTerms = {
      subscriptionId: sourceId,
      planId: "go",
      planVersionId: clearances[0].planVersionId,
    };
    const targetTerms = { subscriptionId: remote.metadata.synza_subscription_id, planId: "plus" };
    const page = await billing.listActivity({ customerId: "org" });
    expect(page.data.find((row) => row.payload.occurrenceId === clearances[0].id)).toMatchObject({
      name: "subscription.intent_cleared",
      payload: { endsAt: cutoff, target: null, assignment: sourceTerms },
    });
    expect(page.data.find((row) => row.payload.occurrenceId === replacements[0].id)).toMatchObject({
      name: "subscription.replaced",
      payload: {
        source: { ...sourceTerms, interval: null },
        target: { ...targetTerms, interval: "month", intervalCount: 3 },
      },
    });
    expect(events).toMatchObject([
      { name: "customer.updated" },
      {
        name: "subscription.intent_cleared",
        payload: {
          occurrenceId: clearances[0].id,
          recordedAt: clearances[0].recordedAt,
          synzaCustomerId: clearances[0].synzaCustomerId,
          customerId: "org",
          endsAt: cutoff,
          assignment: sourceTerms,
        },
      },
      {
        name: "subscription.replaced",
        payload: {
          occurrenceId: replacements[0].id,
          synzaCustomerId: replacements[0].synzaCustomerId,
          customerId: "org",
          source: sourceTerms,
          target: targetTerms,
        },
      },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Resume]]
it.each(["active", "past_due"])(
  "confirms a lost Resume independently of %s upgrade application",
  async (status) => {
    const { billing, remote, apply, state, calls, observer, close } = await setup();
    try {
      await billing.subscribe(target);
      await billing.cancel(source);
      const update = state.update;
      state.update = async (body) => {
        await update(body);
        return Response.json({});
      };
      await expect(billing.resume(source)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect(remote.cancel_at).toBeNull();
      apply();
      remote.status = status;
      calls.length = 0;
      expect(await billing.resume(source)).toEqual({ status: "accepted" });
      expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
        { pendingMutation: null },
      ]);
      expect(
        await observer.all(app.synza_subscription.where({ phase: "accepted", endedAt: null })),
      ).toMatchObject([{ accessEndsAt: null }]);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      remote.status = "active";
      expect(await billing.subscribe(target)).toEqual(accepted);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
      expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    } finally {
      await close();
    }
  },
);

// @lat: [[stripe#Verification by operation]]
it.each(["Cancel", "failed delivery"])(
  "retains the anchor first verified by %s after a lost upgrade",
  async (path) => {
    const {
      billing,
      state,
      remote,
      adjustment,
      event,
      apply,
      jazz,
      observer,
      options,
      calls,
      close,
    } = await setup();
    const restarted = createSynza({
      ...options,
      plans: [...options.plans, plus],
      storage: { type: "host", load: () => ({ jazz, app }) },
    });
    try {
      const update = state.update;
      state.update = async (body) => {
        await update(body);
        return Response.json({});
      };
      await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      state.update = update;
      if (path === "Cancel") expect(await billing.cancel(source)).toEqual({ status: "scheduled" });
      else {
        Object.assign(remote, { latest_invoice: adjustment.id });
        state.adjustments.delete(adjustment.id);
        const delivery = event("customer.subscription.pending_update_applied", remote);
        expect((await billing.handler(delivery)).ok).toBe(false);
        expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
          { status: "failed", processedAt: null },
        ]);
        state.adjustments.set(adjustment.id, adjustment);
      }
      await billing.close();
      remote.pending_update!.billing_cycle_anchor = 111;
      apply();
      await expect(restarted.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
        { replacementAnchorAt: new Date(110000) },
      ]);
      expect((await restarted.check(usage)).balance).toEqual({ remaining: 99n });
      expect(calls.filter((c) => c.startsWith("POST"))).toEqual(
        path === "Cancel" ? [post, post] : [post],
      );
    } finally {
      await restarted.close();
      await close();
    }
  },
);

// @lat: [[stripe#Verification by operation]]
it.each(["changed", "null", "foreign"])(
  "recovers only attributable anchor evidence after restart: %s",
  async (path) => {
    const { billing, options, jazz, observer, state, apply, item, remote, calls, close } =
      await setup();
    const restarted = createSynza({
      ...options,
      plans: [...options.plans, plus],
      storage: { type: "host", load: () => ({ jazz, app }) },
    });
    try {
      const update = state.update;
      state.update = async (body) => {
        await update(body);
        if (path === "null") Object.assign(remote.pending_update!, { billing_cycle_anchor: null });
        if (path === "foreign")
          remote.pending_update!.metadata = { synza_subscription_id: "other" };
        return Response.json(remote);
      };
      if (path === "foreign")
        await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      else expect((await billing.subscribe(target)).status).toBe("interaction_required");
      await billing.close();
      const links = app.synza_stripe_subscription;
      const [link] = await observer.all(links);
      if (path === "foreign") {
        expect(link).toMatchObject({ replacementAnchorAt: null, stripeReplacementInvoiceId: null });
        return;
      }
      remote.pending_update!.billing_cycle_anchor = 111;
      apply();
      if (path === "changed") {
        await expect(restarted.subscribe(target)).rejects.toMatchObject({
          code: "OUTCOME_UNKNOWN",
        });
        expect((await restarted.check(usage)).balance).toEqual({ remaining: 99n });
        expect(await observer.all(links)).toMatchObject([
          { replacementAnchorAt: new Date(110000), currentAssignmentId: link.currentAssignmentId },
        ]);
        item.current_period_start = remote.billing_cycle_anchor = 110;
      } else expect(link).toMatchObject({ replacementAnchorAt: null });
      expect(await restarted.subscribe(target)).toEqual(accepted);
      expect(await observer.all(links)).toMatchObject([
        { replacementAnchorAt: null, replacementSubscriptionId: null },
      ]);
      expect(calls.filter((c) => c.startsWith("POST"))).toEqual([post]);
    } finally {
      await restarted.close();
      await close();
    }
  },
);

// @lat: [[stripe#Verification by operation]]
it("rejects the unchanged renewed source period on immediate application and retry", async () => {
  const { billing, state, apply, item, remote, close } = await setup();
  try {
    item.current_period_start = 300;
    const update = state.update;
    state.update = async (body) => {
      await update(body);
      remote.pending_update!.billing_cycle_anchor = 300;
      apply();
      return Response.json(remote);
    };
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("blocks current Plan selection during unresolved Cancel without a remote read", async () => {
  const { billing, state, calls, close } = await setup();
  try {
    expect(await billing.subscribe(direct)).toEqual(accepted);
    state.update = async () => Response.json({});
    await expect(billing.cancel(source)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    calls.length = 0;
    await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(calls).toEqual([]);
  } finally {
    await close();
  }
});

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.each(["missing adjustment", "unverified target"])(
  "keeps restrictions when a delayed creation Invoice meets a %s",
  async (path) => {
    const {
      billing,
      observer: db,
      invoice,
      event,
      remote,
      apply,
      adjustment,
      state,
      calls,
      close,
    } = await setup();
    try {
      await billing.subscribe(target);
      const [original] = await db.all(app.synza_stripe_subscription);
      const grants = await db.all(app.synza_entitlement.orderBy("id"));
      apply();
      remote.status = "unpaid";
      if (path === "missing adjustment") {
        Object.assign(remote, { latest_invoice: adjustment.id });
        state.adjustments.delete(adjustment.id);
      } else remote.billing_cycle_anchor++;
      calls.length = 0;
      const send = () => billing.handler(event("invoice.paid", invoice));
      expect((await send()).ok).toBe(false);
      expect(await db.all(app.synza_stripe_webhook_event)).toMatchObject([
        { status: "failed", processedAt: null },
      ]);
      expect(await db.all(app.synza_stripe_invoice)).toEqual([]);
      expect(await billing.report(usage)).toEqual({ success: false, consumed: 0n });
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(await db.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
      expect(await db.all(app.synza_stripe_subscription)).toMatchObject([
        {
          currentAssignmentId: original.id,
          stripeStartInvoiceId: invoice.id,
          stripeReplacementInvoiceId: adjustment.id,
          replacementSubscriptionId: original.replacementSubscriptionId,
        },
      ]);
      remote.status = "active";
      if (path === "missing adjustment") state.adjustments.set(adjustment.id, adjustment);
      else remote.billing_cycle_anchor--;
      expect((await send()).status).toBe(204);
      expect(await db.all(app.synza_stripe_webhook_event)).toMatchObject([
        { status: "processed", attemptCount: 2 },
      ]);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
      expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Cancel and move to Free]]
it.each(
  ["Direct Invoice", "Checkout Invoice", "Checkout Session", "command"].flatMap((path) =>
    ["past_due", "active"].map((status) => ({ path, status })),
  ),
)(
  "keeps the expired source cutoff until paid activation: $path, $status",
  async ({ path, status }) => {
    const fixture = await setupPlanChange();
    const { billing, observer, invoice, event, item, session, pay, calls, close } = fixture;
    try {
      item.current_period_end = 2100000000;
      const { remote, apply, adjustment } = simulateReplacement(fixture);
      const checkout = path.startsWith("Checkout");
      if (checkout) {
        await billing.subscribe(input);
        pay();
        if (path === "Checkout Invoice") {
          session.invoice = null;
          Object.assign(remote, { latest_invoice: null });
        }
      }
      expect(await billing.subscribe(checkout ? input : direct)).toEqual(accepted);
      await billing.report(usage);
      await billing.subscribe(target);
      await billing.cancel(source);
      const cutoff = item.current_period_end * 1000;
      const [binding] = await observer.all(app.synza_stripe_subscription);
      const grants = await observer.all(app.synza_entitlement.orderBy("id"));
      const activity = await observer.all(app.synza_activity_log.orderBy("id"));
      expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      apply();
      adjustment.status = "open";
      remote.status = status;
      calls.length = 0;
      const send = (id: string) =>
        billing.handler(
          path === "Checkout Session"
            ? event("checkout.session.completed", session, id)
            : event("invoice.paid", invoice, id),
        );
      if (path === "command") await billing.subscribe(target);
      else expect((await send("evt_old")).status).toBe(204);
      vi.useFakeTimers({ toFake: ["Date"], now: cutoff + 1 });
      expect(await billing.check(usage)).toEqual({ allowed: false, balance: null });
      expect(await billing.report(usage)).toEqual({ success: false, consumed: 0n });
      expect(await observer.all(app.synza_subscription.where({ id: binding.id }))).toMatchObject([
        { accessEndsAt: new Date(cutoff) },
      ]);
      expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
      expect(await observer.all(app.synza_activity_log.orderBy("id"))).toEqual(activity);
      expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
        {
          currentAssignmentId: binding.id,
          stripeStartInvoiceId: invoice.id,
          stripeReplacementInvoiceId: adjustment.id,
          replacementSubscriptionId: binding.replacementSubscriptionId,
        },
      ]);
      remote.status = "active";
      adjustment.status = "paid";
      if (path === "command") expect(await billing.subscribe(target)).toEqual(accepted);
      else {
        expect((await send("evt_paid")).status).toBe(204);
        await billing.report(usage);
        expect((await send("evt_paid")).status).toBe(204);
        expect(await observer.all(app.synza_stripe_webhook_event)).toHaveLength(2);
        for (const receipt of await observer.all(app.synza_stripe_webhook_event))
          expect(receipt).toMatchObject({ status: "processed", attemptCount: 1 });
      }
      expect((await billing.check(usage)).balance).toEqual({
        remaining: path === "command" ? 200n : 199n,
      });
      const moved = new Date(item.current_period_end * 1000);
      expect(moved.getTime()).toBeGreaterThan(cutoff);
      const current = await observer.all(
        app.synza_subscription.where({ phase: "accepted", endedAt: null }),
      );
      expect(current).toHaveLength(1);
      const [replacement] = current;
      expect(replacement).toMatchObject({
        id: binding.replacementSubscriptionId,
        sourceAssignmentId: binding.id,
        accessEndsAt: moved,
      });
      expect(await observer.all(app.synza_subscription.where({ id: binding.id }))).toMatchObject([
        { accessEndsAt: new Date(cutoff), endedAt: replacement.activatedAt },
      ]);
      const changes = await observer.all(
        app.synza_activity_log.where({ subscriptionId: replacement.id }),
      );
      expect(changes).toHaveLength(2);
      expect(changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "subscription.end_scheduled",
            recordedAt: replacement.activatedAt,
            effectiveAt: moved,
            details: { cutoff: moved.toISOString() },
          }),
          expect.objectContaining({
            kind: "subscription.replaced",
            effectiveAt: replacement.activatedAt,
          }),
        ]),
      );
      const after = await observer.all(app.synza_entitlement.orderBy("id"));
      expect(after.filter((row) => row.subscriptionId !== replacement.id)).toEqual(grants);
      expect(after.filter((row) => row.subscriptionId === replacement.id)).toMatchObject([
        { limit: 200n, balance: path === "command" ? 200n : 199n },
      ]);
      vi.setSystemTime(moved);
      expect(await billing.check(usage)).toEqual({ allowed: false, balance: null });
      expect(await billing.report(usage)).toEqual({ success: false, consumed: 0n });
      expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(after);
      expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
        {
          currentAssignmentId: binding.replacementSubscriptionId,
          stripeStartInvoiceId: invoice.id,
          stripeReplacementInvoiceId: null,
          replacementSubscriptionId: null,
        },
      ]);
      expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    } finally {
      vi.useRealTimers();
      await close();
    }
  },
);

// @lat: [[subscription#Cancel and move to Free]]
it("does not extend the source cutoff from an unpaid applied upgrade", async () => {
  const { billing, apply, adjustment, remote, observer, close } = await setup();
  try {
    await billing.subscribe(target);
    await billing.cancel(source);
    const cutoff = remote.cancel_at;
    apply();
    adjustment.status = "open";
    expect(remote.cancel_at).not.toBe(cutoff);
    await billing.subscribe(target);
    expect(
      await observer.all(app.synza_subscription.where({ phase: "accepted", endedAt: null })),
    ).toMatchObject([{ accessEndsAt: new Date(cutoff! * 1000) }]);
    adjustment.status = "paid";
    expect(await billing.subscribe(target)).toEqual(accepted);
    expect(
      await observer.all(app.synza_subscription.where({ phase: "accepted", endedAt: null })),
    ).toMatchObject([{ accessEndsAt: new Date(remote.cancel_at! * 1000) }]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Renewal and payment failure]]
it.each(["lifecycle", "lost response", "command"])(
  "restores only the verified source without the adjustment on a %s",
  async (path) => {
    const { billing, remote, state, adjustment, observer, event, calls, notices, close } =
      await setup();
    try {
      if (path === "lost response") {
        const update = state.update;
        state.update = async (body) => {
          await update(body);
          return Response.json({});
        };
        await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
        Object.assign(remote, { latest_invoice: adjustment.id });
        state.adjustments.delete(adjustment.id);
      } else await billing.subscribe(target);
      const bindings = app.synza_stripe_subscription;
      const [binding] = await observer.all(bindings);
      const grants = await observer.all(app.synza_entitlement.orderBy("id"));
      const send = (id: string) =>
        billing.handler(event("customer.subscription.updated", remote, id));
      remote.status = "unpaid";
      expect((await send("evt_stop")).status).toBe(204);
      expect((await billing.check(usage)).allowed).toBe(false);
      remote.status = "active";
      Object.assign(remote, { latest_invoice: adjustment.id });
      state.adjustments.delete(adjustment.id);
      const update = remote.pending_update!;
      const metadata = update.metadata;
      update.metadata = { synza_subscription_id: "different" };
      expect((await send("evt_uncertain")).ok).toBe(false);
      expect((await billing.check(usage)).allowed).toBe(false);
      update.metadata = metadata;
      calls.length = 0;
      if (path !== "command") {
        expect((await send("evt_restore")).status).toBe(204);
        expect((await send("evt_restore")).status).toBe(204);
        expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
      } else {
        await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      }
      expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
      expect(await observer.all(bindings)).toMatchObject([
        {
          currentAssignmentId: binding.currentAssignmentId,
          replacementSubscriptionId: binding.replacementSubscriptionId,
          stripeReplacementInvoiceId: path === "lost response" ? null : adjustment.id,
        },
      ]);
      expect(notices).toEqual(["customer.updated", "customer.updated"]);
      state.adjustments.set(adjustment.id, adjustment);
      expect((await billing.subscribe(target)).status).toBe("interaction_required");
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
      expect(notices).toHaveLength(2);
    } finally {
      await close();
    }
  },
);

// @lat: [[webhook#When handlers run]]
it("notifies a committed restriction even when payment interaction fails", async () => {
  const { billing, remote, adjustment, state, notices, calls, close } = await setup();
  try {
    await billing.subscribe(target);
    remote.status = "unpaid";
    const payments = adjustment.payments;
    Object.assign(adjustment, { payments: undefined });
    const atInteraction: string[][] = [];
    state.beforeInvoicePayments = () => {
      atInteraction.push([...notices]);
    };
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(atInteraction).toEqual([["customer.updated"]]);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(notices).toEqual(["customer.updated"]);
    adjustment.payments = payments;
    expect((await billing.subscribe(target)).status).toBe("interaction_required");
    expect(notices).toHaveLength(1);
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([post]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.each(["invoice.paid", "customer.subscription.pending_update_applied"])(
  "resolves settled work after termination through %s without reopening the target",
  async (type) => {
    const { billing, remote, apply, adjustment, observer, event, notices, calls, close } =
      await setup();
    try {
      await billing.subscribe(target);
      const [original] = await observer.all(app.synza_stripe_subscription);
      apply();
      remote.status = "canceled";
      expect((await billing.handler(event("customer.subscription.deleted", remote))).status).toBe(
        204,
      );
      await billing.report(usage);
      const snapshot = async () => ({
        grants: await observer.all(app.synza_entitlement.orderBy("id")),
        activity: await observer.all(app.synza_activity_log.orderBy("id")),
        current: await observer.all(
          app.synza_subscription.where({ phase: "accepted" }).orderBy("id"),
        ),
      });
      const before = await snapshot();
      const send = () =>
        billing.handler(event(type, type === "invoice.paid" ? adjustment : remote));
      notices.length = calls.length = 0;
      expect([(await send()).status, (await send()).status]).toEqual([204, 204]);
      expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
        {
          currentAssignmentId: original.currentAssignmentId,
          stripeStartInvoiceId: original.stripeStartInvoiceId,
          replacementSubscriptionId: null,
          stripeReplacementInvoiceId: null,
        },
      ]);
      expect(
        await observer.all(
          app.synza_subscription.where({ id: original.replacementSubscriptionId! }),
        ),
      ).toMatchObject([{ phase: "closed", activatedAt: null }]);
      expect(await snapshot()).toEqual(before);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
      expect(notices).not.toContain("customer.updated");
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
      expect((await billing.subscribe(input)).status).toBe("interaction_required");
    } finally {
      await close();
    }
  },
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.each(["unpaid", "canceled"])(
  "applies %s despite an invalid replacement Price mapping",
  async (status) => {
    const { billing, remote, observer, event, notices, calls, close } = await setup();
    try {
      await billing.subscribe(target);
      const [binding] = await observer.all(app.synza_stripe_subscription);
      const [mapping] = await observer.all(
        app.synza_stripe_plan.where({ stripePriceId: "price_plus" }),
      );
      const sourceGrants = app.synza_entitlement.where({
        subscriptionId: binding.currentAssignmentId!,
      });
      const before = await observer.all(sourceGrants);
      await observer
        .update(app.synza_stripe_plan, mapping.id, { stripePriceId: "" })
        .wait({ tier: "global" });
      remote.status = status;
      const terminated = status === "canceled";
      const type = terminated ? "customer.subscription.deleted" : "customer.subscription.updated";
      const send = () => billing.handler(event(type, remote));
      const first = await send();
      expect({
        status: first.status,
        check: await billing.check(usage),
        report: await billing.report(usage),
      }).toEqual({
        status: terminated ? 204 : 409,
        check: { allowed: terminated, balance: terminated ? { remaining: 10n } : null },
        report: terminated ? { success: true, consumed: 1n } : { success: false, consumed: 0n },
      });
      expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
        { status: terminated ? "processed" : "failed", attemptCount: 1 },
      ]);
      const activity = await observer.all(app.synza_activity_log.orderBy("id"));
      expect(
        activity.filter(
          (row) =>
            row.kind === (terminated ? "subscription.ended" : "subscription.eligibility_changed"),
        ),
      ).toMatchObject([{ subscriptionId: binding.currentAssignmentId }]);
      const grants = await observer.all(app.synza_entitlement.orderBy("id"));
      expect(
        grants.filter((row) => row.subscriptionId === binding.replacementSubscriptionId),
      ).toEqual([]);
      await observer
        .update(app.synza_stripe_plan, mapping.id, { stripePriceId: mapping.stripePriceId })
        .wait({ tier: "global" });
      expect((await send()).status).toBe(204);
      expect((await send()).status).toBe(204);
      expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
        { status: "processed", attemptCount: terminated ? 1 : 2 },
      ]);
      expect(await observer.all(sourceGrants)).toEqual(before);
      expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
      expect(await observer.all(app.synza_activity_log.orderBy("id"))).toEqual(activity);
      expect((await billing.check(usage)).balance).toEqual(terminated ? { remaining: 9n } : null);
      expect(notices).toEqual(["customer.updated"]);
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([post]);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#New subscriptions#Activation]]
it.each(["subscribe", "cancel", "webhook"])(
  "keeps the effective cutoff when %s cannot accept the upgrade",
  async (path) => {
    const { billing, apply, remote, observer, event, notices, calls, close } = await setup();
    try {
      await billing.subscribe(target);
      const [binding] = await observer.all(app.synza_stripe_subscription);
      const grants = await observer.all(app.synza_entitlement.orderBy("id"));
      apply();
      remote.cancel_at = 200;
      const send = () =>
        billing.handler(event("customer.subscription.pending_update_applied", remote));
      for (const attempt of [1, 2]) {
        if (path === "webhook") {
          expect((await send()).ok).toBe(false);
          expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
            { status: "failed", attemptCount: attempt, processedAt: null },
          ]);
        } else {
          await expect(
            path === "subscribe" ? billing.subscribe(target) : billing.cancel(source),
          ).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
          expect(await observer.all(app.synza_stripe_webhook_event)).toEqual([]);
        }
        expect({ check: await billing.check(usage), report: await billing.report(usage) }).toEqual({
          check: { allowed: false, balance: null },
          report: { success: false, consumed: 0n },
        });
        expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
        expect(
          await observer.all(app.synza_subscription.where({ phase: "pending" })),
        ).toMatchObject([{ id: binding.replacementSubscriptionId, activatedAt: null }]);
        expect(
          await observer.all(app.synza_activity_log.where({ kind: "subscription.end_scheduled" })),
        ).toMatchObject([
          { subscriptionId: binding.currentAssignmentId, effectiveAt: new Date(200000) },
        ]);
        expect(
          await observer.all(
            app.synza_activity_log.where({ subscriptionId: binding.replacementSubscriptionId! }),
          ),
        ).toEqual([]);
      }
      expect(notices).toEqual(["customer.updated"]);
      remote.cancel_at = remote.items.data[0].current_period_end;
      expect((await send()).status).toBe(204);
      expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
        { status: "processed", attemptCount: path === "webhook" ? 3 : 1 },
      ]);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
      expect(
        await observer.all(
          app.synza_activity_log.where({
            kind: "subscription.replaced",
            subscriptionId: binding.replacementSubscriptionId!,
          }),
        ),
      ).toHaveLength(1);
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([post]);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Change a Plan#Change charging]]
it("recovers a paid upgrade after target renewal without using the renewal Invoice", async () => {
  const { billing, apply, remote, item, adjustment, invoice, calls, close } = await setup();
  try {
    await billing.subscribe(target);
    apply();
    item.current_period_start = item.current_period_end;
    item.current_period_end += 100;
    remote.latest_invoice = {
      ...invoice,
      id: "in_renew",
      billing_reason: "subscription_cycle",
      status: "open",
    };
    expect(await billing.subscribe(target)).toEqual(accepted);
    expect(calls).toContain(`GET /v1/invoices/${adjustment.id}`);
    expect(calls.filter((call) => call.startsWith("POST"))).toEqual([post]);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      {
        planId: "plus",
        currentPeriodStart: new Date(item.current_period_start * 1000),
      },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("releases an expired obligation after termination without replacing the Free successor", async () => {
  const { billing, remote, adjustment, event, observer, close } = await setup();
  try {
    await billing.subscribe(target);
    remote.status = "canceled";
    expect((await billing.handler(event("customer.subscription.deleted", remote))).status).toBe(
      204,
    );
    await billing.report(usage);
    remote.pending_update = null;
    adjustment.status = "void";
    expect((await billing.handler(event("invoice.voided", adjustment))).status).toBe(204);
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeReplacementInvoiceId: null, replacementSubscriptionId: null },
    ]);
    expect(await observer.all(app.synza_subscription.where({ phase: "closed" }))).toHaveLength(1);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("rejects conflicting finalized attribution for the retained adjustment", async () => {
  const { billing, adjustment, apply, close } = await setup();
  try {
    await billing.subscribe(target);
    apply();
    adjustment.parent.subscription_details.metadata = { synza_subscription_id: "another" };
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it.each(["creation", "End"])(
  "accepts application after %s observes the new period first",
  async (path) => {
    const { billing, state, invoice, event, apply, remote, close, observer } = await setup();
    try {
      await billing.subscribe(target);
      if (path === "creation") {
        apply();
        expect((await billing.handler(event("invoice.paid", invoice))).status).toBe(204);
      } else {
        const send = state.update;
        state.update = async (body) => {
          await send(body);
          apply();
          return Response.json(remote);
        };
        expect(await billing.cancel(source)).toEqual({ status: "scheduled" });
      }
      expect(await billing.subscribe(target)).toEqual(accepted);
      expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
        {
          stripeStartInvoiceId: invoice.id,
          currentAssignmentId: remote.metadata.synza_subscription_id,
          currentPeriodStartAt: new Date(110000),
        },
      ]);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("permits a new selection only after a definitive Price refusal", async () => {
  const { billing, state, calls, observer, close } = await setup();
  try {
    const update = state.update;
    state.update = async () =>
      Response.json(
        {
          error: {
            type: "invalid_request_error",
            code: "resource_missing",
            param: "items[0][price]",
          },
        },
        { status: 400 },
      );
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await observer.all(app.synza_subscription.where({ phase: "closed" }))).toHaveLength(1);
    state.update = update;
    expect((await billing.subscribe(target)).status).toBe("interaction_required");
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([post, post]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Subscription results]]
it("retains the adjustment when its payment details cannot be read", async () => {
  const { billing, adjustment, observer, close } = await setup();
  try {
    const payment = adjustment.payments.data[0];
    payment.invoice = "wrong";
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeReplacementInvoiceId: adjustment.id },
    ]);
    payment.invoice = adjustment.id;
    expect((await billing.subscribe(target)).status).toBe("interaction_required");
  } finally {
    await close();
  }
});

// @lat: [[subscription#Change a Plan#Change charging]]
it("rejects an unchanged anchor even if the applied item and payment match", async () => {
  const { billing, apply, item, remote, close } = await setup();
  try {
    await billing.subscribe(target);
    apply();
    remote.billing_cycle_anchor = item.current_period_start = 100;
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("keeps the original target through competing reservation and prior payment failure", async () => {
  const { billing, state, remote, adjustment, close, calls } = await setup();
  try {
    let winner;
    state.beforeSubscription = async () => {
      state.beforeSubscription = async () => {};
      winner = await billing.subscribe(target);
    };
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(winner).toMatchObject({ status: "interaction_required" });
    remote.status = "past_due";
    adjustment.payments.data[0].payment.payment_intent.status = "requires_payment_method";
    adjustment.hosted_invoice_url = "";
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "PAYMENT_REQUIRED" });
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([post]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it("accepts termination and Free fallback independently of unresolved adjustment payment", async () => {
  const { billing, remote, apply, event, observer, close } = await setup();
  try {
    await billing.subscribe(target);
    remote.status = "canceled";
    expect((await billing.handler(event("customer.subscription.deleted", remote))).status).toBe(
      204,
    );
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    await billing.report(usage);
    apply();
    remote.status = "active";
    await billing.handler(event("customer.subscription.pending_update_applied", remote));
    expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeReplacementInvoiceId: "in_change0" },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Renewal and payment failure]]
it("preserves a restriction when payment verification fails on a command", async () => {
  const { billing, remote, notices, close } = await setup();
  try {
    await billing.subscribe(target);
    remote.status = "unpaid";
    remote.pending_update = null;
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(notices).toEqual(["customer.updated"]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("recovers a lost adjustment link from a finalized event when renewal supersedes latest_invoice", async () => {
  const { billing, state, remote, adjustment, invoice, event, observer, close } = await setup();
  try {
    const update = state.update;
    state.update = async (body) => {
      await update(body);
      return Response.json({});
    };
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    remote.pending_update = null;
    remote.latest_invoice = { ...invoice, id: "in_renew", billing_reason: "subscription_cycle" };
    adjustment.status = "void";
    expect((await billing.handler(event("invoice.voided", adjustment))).status).toBe(204);
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { replacementSubscriptionId: null, stripeReplacementInvoiceId: null },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("does not let an upgrade response erase an intervening End", async () => {
  const { billing, state, calls, observer, close } = await setup();
  try {
    const update = state.update;
    let end;
    state.update = async (body) => {
      const response = await update(body);
      if (body.has("items[0][price]")) end = await billing.cancel(source);
      return response;
    };
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(end).toEqual({ status: "scheduled" });
    expect((await billing.subscribe(target)).status).toBe("interaction_required");
    expect(
      await observer.all(app.synza_subscription.where({ phase: "accepted", endedAt: null })),
    ).toMatchObject([{ accessEndsAt: new Date(2100000000000) }]);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([post, post]);
  } finally {
    await close();
  }
});

async function setup() {
  const fixture = await setupPlanChange();
  fixture.item.current_period_end = 2100000000;
  const change = simulateReplacement(fixture);
  await fixture.billing.subscribe(direct);
  await fixture.billing.report(usage);
  fixture.calls.length = fixture.notices.length = 0;
  return { ...fixture, ...change };
}

// @lat: [[subscription#Change a Plan#Paid change admission]]
it.each([
  "past_due",
  "trialing",
  "paused",
  "unpaid",
  "schedule",
  "wrong price",
  "manual",
  "forceCheckout",
  "End",
])("does not dispatch an upgrade for %s", async (reason) => {
  const { billing, calls, remote, item, observer, close } = await setup();
  try {
    if (reason === "End") await billing.cancel(source);
    if (reason === "schedule") remote.schedule = "sub_sched";
    if (reason === "manual") remote.collection_method = "send_invoice";
    if (reason === "wrong price") item.price.id = "other";
    if (["past_due", "trialing", "paused", "unpaid"].includes(reason)) remote.status = reason;
    calls.length = 0;
    await expect(
      billing.subscribe({
        ...target,
        forceCheckout: reason === "forceCheckout",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    expect(await observer.all(app.synza_subscription.where({ phase: "pending" }))).toEqual([]);
    expect((await billing.check(usage)).allowed).toBe(!["paused", "unpaid"].includes(reason));
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation]]
it("accepts correlated immediate application without relying on the latest Invoice", async () => {
  const { billing, calls, invoice, remote, apply, state, close } = await setup();
  try {
    invoice.status = "open";
    const update = state.update;
    state.update = async (body) => {
      await update(body);
      apply();
      return Response.json({ ...remote, latest_invoice: null });
    };
    expect(await billing.subscribe(target)).toEqual(accepted);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one", post]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("accepts a webhook before the update returns and preserves subsequent consumption", async () => {
  const { billing, remote, apply, state, event, observer, close } = await setup();
  try {
    const update = state.update;
    let delivered;
    state.update = async (body) => {
      const response = await update(body);
      apply();
      delivered = (
        await billing.handler(event("customer.subscription.pending_update_applied", remote))
      ).status;
      await billing.report(usage);
      return response;
    };
    expect(await billing.subscribe(target)).toEqual(accepted);
    expect(delivered).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    expect(
      await observer.all(app.synza_activity_log.where({ kind: "subscription.replaced" })),
    ).toHaveLength(2);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Renewal and payment failure]]
it("restricts independently of missing attribution and never grants on unpaid application", async () => {
  const { billing, remote, apply, adjustment, event, observer, close } = await setup();
  try {
    await billing.subscribe(target);
    const pendingUpdate = remote.pending_update;
    remote.status = "paused";
    remote.pending_update = null;
    expect((await billing.handler(event("customer.subscription.paused", remote))).ok).toBe(false);
    expect((await billing.check(usage)).allowed).toBe(false);
    remote.pending_update = pendingUpdate;
    apply();
    remote.status = "active";
    adjustment.status = "open";
    await billing.handler(event("customer.subscription.resumed", remote));
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(await observer.all(app.synza_subscription.where({ phase: "pending" }))).toHaveLength(1);
    adjustment.status = "paid";
    expect(await billing.subscribe(target)).toEqual(accepted);
  } finally {
    await close();
  }
});

// @lat: [[subscription#New subscriptions#Activation]]
it.effect(
  "rolls back the complete replacement on a failed grant and retries without a new charge",
  () =>
    Effect.gen(function* () {
      const db = yield* memoryDatabase({ app, permissions });
      const f = checkout();
      const { apply } = simulateReplacement(f);
      const ctx = authorityContext(
        db,
        prepareCatalog([...f.options.plans, plus], "usd"),
        f.options,
      );
      yield* syncCatalog(ctx);
      yield* upsertCustomer(ctx, { id: "org", upsertProviderCustomer: true });
      yield* subscribe(ctx, direct);
      yield* report(ctx, usage);
      f.calls.length = 0;
      yield* subscribe(ctx, target);
      apply();
      const [{ id: _id, ...copy }] = yield* db.all(app.synza_plan_feature.where({ limit: 200n }));
      const duplicate = yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_plan_feature, copy),
      );
      const before = yield* db.all(app.synza_subscription.orderBy("id"));
      assert.strictEqual((yield* Effect.flip(subscribe(ctx, target)))._tag, "InvalidGrant");
      assert.deepStrictEqual(yield* db.all(app.synza_subscription.orderBy("id")), before);
      assert.deepStrictEqual((yield* check(ctx, usage)).balance, { remaining: 99n });
      yield* db.serializableTransaction((tx) => tx.delete(app.synza_plan_feature, duplicate.id));
      // @lat: [[entitlement#Reset recurring allowances]]
      yield* TestClock.adjust("2 days");
      assert.deepStrictEqual(yield* subscribe(ctx, target), accepted);
      const [current] = yield* db.all(
        app.synza_subscription.where({ endedAt: null, phase: "accepted" }),
      );
      const [grant] = yield* db.all(app.synza_entitlement.where({ subscriptionId: current.id }));
      assert.deepStrictEqual(current.activatedAt, new Date("1970-01-03T00:00:00Z"));
      assert.deepStrictEqual(grant.nextResetAt, new Date("1971-01-03T00:00:00Z"));
      assert.deepStrictEqual(
        f.calls.filter((c) => c.startsWith("POST")),
        [post],
      );
    }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("does not dispatch after losing the upgrade reservation verdict", () =>
  Effect.gen(function* () {
    const { left } = yield* authorityClients({ app, permissions });
    const f = checkout();
    simulateReplacement(f);
    const catalog = prepareCatalog([...f.options.plans, plus], "usd");
    const ctx = authorityContext(left, catalog, f.options);
    yield* syncCatalog(ctx);
    yield* upsertCustomer(ctx, { id: "org", upsertProviderCustomer: true });
    yield* subscribe(ctx, direct);
    f.calls.length = 0;
    const lost = authorityContext(
      {
        ...left,
        serializableTransaction: (body) =>
          left.serializableTransaction(body).pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                const [binding] = yield* left.all(app.synza_stripe_subscription);
                if (binding.replacementSubscriptionId)
                  return yield* new JazzError({
                    operation: "serializableTransaction",
                    cause: "lost",
                  });
              }),
            ),
          ),
      },
      catalog,
      f.options,
    );
    assert.strictEqual((yield* Effect.flip(subscribe(lost, target)))._tag, "AcceptanceUnknown");
    assert.strictEqual((yield* Effect.flip(subscribe(ctx, target)))._tag, "SubscriptionUnknown");
    assert.isEmpty(f.calls.filter((c) => c.startsWith("POST")));
  }),
);

// @lat: [[subscription#Change a Plan#Replacement allowances]]
it.effect("serializes Report against paid replacement on two authority clients", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const f = checkout();
    const { apply } = simulateReplacement(f);
    const catalog = prepareCatalog([...f.options.plans, plus], "usd");
    const ctx = authorityContext(left, catalog, f.options);
    yield* syncCatalog(ctx);
    yield* upsertCustomer(ctx, { id: "org", upsertProviderCustomer: true });
    yield* subscribe(ctx, direct);
    yield* subscribe(ctx, target);
    apply();
    const winner = subscribe(authorityContext(right, catalog, f.options), target).pipe(
      Effect.map((result) => assert.deepStrictEqual(result, accepted)),
    );
    const racing = authorityContext(beforeFirstCommit(left, winner), catalog, f.options);
    assert.isTrue((yield* report(racing, { ...usage, amount: 3 })).success);
    assert.deepStrictEqual((yield* check(ctx, usage)).balance, { remaining: 197n });
  }),
);

// @lat: [[subscription#Change a Plan#Change charging]]
it("continues the adjustment and grants Fresh only on verified application", async () => {
  const fixture = await setup();
  const { billing, state, calls, observer, remote, adjustment, apply, notices, event, close } =
    fixture;
  try {
    const interaction = await billing.subscribe(target);
    expect(interaction).toMatchObject({
      status: "interaction_required",
      requiredAction: { paymentIntentId: "pi_one" },
    });
    const [assigned] = await observer.all(
      app.synza_subscription.where({ phase: "accepted", endedAt: null }),
    );
    const [reserved] = await observer.all(app.synza_subscription.where({ phase: "pending" }));
    expect(reserved).toMatchObject({
      synzaCustomerId: assigned.synzaCustomerId,
      sourceAssignmentId: assigned.id,
      timing: "immediate",
    });
    expect(remote.pending_update?.metadata.synza_subscription_id).toBe(reserved.id);
    expect(Object.fromEntries(state.request)).toMatchObject({
      "billing_cycle_anchor[type]": "now",
      "items[0][id]": "si_one",
      "items[0][price]": "price_plus",
      "metadata[synza_subscription_id]": reserved.id,
      payment_behavior: "pending_if_incomplete",
      proration_behavior: "always_invoice",
    });
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeReplacementInvoiceId: adjustment.id, stripeStartInvoiceId: "in_one" },
    ]);
    state.method = "";
    expect(await billing.subscribe({ ...target, forceCheckout: true })).toEqual(interaction);
    await expect(billing.subscribe({ ...source, planId: "free" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    adjustment.payments.data[0].payment.payment_intent.status = "requires_payment_method";
    expect(await billing.subscribe(target)).toMatchObject({
      paymentUrl: adjustment.hosted_invoice_url,
    });
    adjustment.status = "paid";
    expect((await billing.handler(event("invoice.paid", adjustment))).status).toBe(204);
    expect(await billing.subscribe(target)).toEqual(pending);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(notices).not.toContain("customer.updated");
    apply();
    // @lat: [[stripe#Operation identity and correlation]]
    const priorNotices = [...notices];
    for (const role of ["stripeStartInvoiceId", "stripeReplacementInvoiceId"] as const) {
      const repair = await fixture.claimInvoice(role, adjustment.id);
      const disputed = await fixture.subscriptionState();
      await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      expect(await fixture.subscriptionState()).toEqual(disputed);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      expect(notices).toEqual(priorNotices);
      await repair();
    }
    expect(await billing.subscribe(target)).toEqual(accepted);
    await billing.report(usage);
    const deliver = () =>
      billing.handler(event("customer.subscription.pending_update_applied", remote));
    expect((await deliver()).status).toBe(204);
    const before = [...calls];
    expect((await deliver()).status).toBe(204);
    expect(calls).toEqual(before);
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([post]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      {
        currentAssignmentId: remote.metadata.synza_subscription_id,
        stripeReplacementInvoiceId: null,
        replacementSubscriptionId: null,
        currentPeriodStartAt: new Date(110000),
      },
    ]);
    expect(notices.filter((n) => n === "customer.updated")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("blocks Cancel before dispatch evidence and recovers a lost response without replay", async () => {
  const { billing, state, calls, close } = await setup();
  try {
    const update = state.update;
    let blocked;
    state.update = async (body) => {
      if (!body.has("items[0][id]")) return update(body);
      blocked = await billing.cancel(source).catch((e) => e.code);
      await update(body);
      return Response.json({});
    };
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(blocked).toBe("OUTCOME_UNKNOWN");
    expect((await billing.subscribe(target)).status).toBe("interaction_required");
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([post]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it.each(["before", "after"])(
  "preserves End when its response arrives %s replacement",
  async (order) => {
    const { billing, observer, state, remote, apply, event, item, close, calls } = await setup();
    try {
      await billing.subscribe(target);
      const update = state.update;
      const finish = async () => {
        apply();
        expect(
          (await billing.handler(event("customer.subscription.pending_update_applied", remote)))
            .status,
        ).toBe(204);
        await billing.report(usage);
      };
      state.update = async (body) => {
        const response = await update(body);
        if (order === "after") await finish();
        return response;
      };
      const outcome = await billing.cancel(source).catch((e) => e.code);
      expect(Object.fromEntries(state.request)).toEqual({ cancel_at_period_end: "true" });
      if (order === "before") {
        expect(outcome).toEqual({ status: "scheduled" });
        await finish();
      } else expect(outcome).toBe("OUTCOME_UNKNOWN");
      expect(item.current_period_end).toBe(2100000100);
      expect(
        await observer.all(app.synza_subscription.where({ phase: "accepted", endedAt: null })),
      ).toMatchObject([
        { id: remote.metadata.synza_subscription_id, accessEndsAt: new Date(2100000100000) },
      ]);
      expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
        { pendingMutation: null },
      ]);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
      expect(calls.filter((c) => c.startsWith("POST"))).toEqual([post, post]);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("requires attributable closure despite disappearance and renewal", async () => {
  const { billing, remote, adjustment, invoice, event, item, observer, close } = await setup();
  try {
    await billing.subscribe(target);
    await billing.cancel(source);
    remote.pending_update = null;
    remote.latest_invoice = { ...invoice, id: "in_renew", billing_reason: "subscription_cycle" };
    const send = () =>
      billing.handler(event("customer.subscription.pending_update_expired", remote));
    expect((await send()).ok).toBe(false);
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    adjustment.status = "void";
    expect((await send()).status).toBe(204);
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      {
        replacementSubscriptionId: null,
        stripeReplacementInvoiceId: null,
        replacementAnchorAt: null,
      },
    ]);
    expect(
      await observer.all(app.synza_subscription.where({ phase: "accepted", endedAt: null })),
    ).toMatchObject([{ accessEndsAt: new Date(item.current_period_end * 1000) }]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    await expect(billing.subscribe(target)).rejects.toMatchObject({ code: "CONFLICT" });
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("preserves the Checkout Start and two successors across late deliveries", async () => {
  const fixture = checkout();
  const { state, event, invoice, pay, subscription, calls } = fixture;
  const max = plan({
    id: "max",
    group: "base",
    prices: [{ interval: "month", intervalCount: 3, amount: 30 }],
    includes: plus.includes,
  });
  const price = state.price;
  state.price = (body) => (body.get("unit_amount") === "3000" ? "price_max" : price(body));
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...fixture.options,
    plans: [...fixture.options.plans, plus, max],
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    const observer = (await jazz.createClient()).db;
    await billing.syncCatalog();
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(input);
    const session = structuredClone(pay());
    await billing.subscribe(input);
    const start = structuredClone(subscription);
    const first = simulateReplacement(fixture);
    await billing.subscribe(target);
    first.apply();
    expect(await billing.subscribe(target)).toEqual(accepted);
    const second = simulateReplacement(fixture);
    const selection = { ...target, planId: "max" } as const;
    await billing.subscribe(selection);
    second.apply();
    expect(await billing.subscribe(selection)).toEqual(accepted);
    await billing.report(usage);
    const assignments = await observer.all(app.synza_subscription.orderBy("id"));
    const [current] = assignments.filter((row) => !row.endedAt);
    expect(current.sourceAssignmentId).toBe(
      first.adjustment.parent.subscription_details.metadata.synza_subscription_id,
    );
    expect(
      assignments.find((row) => row.id === current.sourceAssignmentId)?.sourceAssignmentId,
    ).toBe(session.client_reference_id);
    calls.length = 0;
    for (const [type, object, id] of [
      ["checkout.session.completed", session, "evt_checkout"],
      ["customer.subscription.created", start, "evt_start"],
      ["invoice.paid", invoice, "evt_creation"],
      ["invoice.paid", first.adjustment, "evt_first"],
      ["customer.subscription.updated", start, "evt_update"],
    ] as const)
      expect((await billing.handler(event(type, object, id))).status).toBe(204);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "max" },
    ]);
    expect(await observer.all(app.synza_subscription.orderBy("id"))).toEqual(assignments);
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      {
        id: session.client_reference_id,
        stripeCheckoutSessionId: session.id,
        stripeStartInvoiceId: invoice.id,
        stripeSubscriptionId: subscription.id,
        currentAssignmentId: current.id,
        stripeReplacementInvoiceId: null,
      },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});
