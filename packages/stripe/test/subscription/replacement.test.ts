import { assert, expect, it } from "@effect/vitest";
import { Effect } from "effect";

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
  go,
  input,
  origin,
  plus,
  setupPlanChange,
  simulateReplacement,
  usage,
  authorityContext,
} from "./fixture.ts";

const start = { customerId: "org", planId: "go", intervalCount: 3 } as const;
const upgrade = { ...start, planId: "plus", interval: "month" } as const;
const annual = {
  customerId: "org",
  planId: "plus",
  interval: "year",
} as const;
const send = "POST /v1/subscriptions/sub_one";

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect.each(["setup", "selection"])(
  "continues the identical pending upgrade during %s",
  (stage) =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const fixture = checkout();
      const catalog = prepareCatalog([go, plus], "usd");
      const ctx = authorityContext(right, catalog, fixture.options);
      yield* publishCatalog(ctx, { approve: () => true });
      yield* saveCustomer(left, app, { id: "org" });
      yield* subscribe(ctx, start);
      const { remote } = simulateReplacement(fixture);
      const payment = {
        status: "interaction_required",
        paymentUrl: null,
        requiredAction: {
          type: "use_stripe_sdk",
          paymentIntentId: fixture.intent.id,
          clientSecret: fixture.intent.client_secret,
        },
      } as const;
      const select = (db: typeof left, name: string) => {
        const caller = authorityContext(db, catalog, fixture.options);
        caller.identify = ({ action }) => (action === "subscribe" ? { id: "org", name } : null);
        return subscribe.execute(
          caller,
          new Request(`${origin}/synza/api/subscribe`, { method: "POST" }),
          upgrade,
        );
      };
      const winner = select(right, "Winner").pipe(
        Effect.map((result) => {
          assert.deepEqual(result, payment);
        }),
      );
      const db = beforeFirstCommit(left, winner);
      const result = yield* stage === "setup"
        ? select(db, "Retry")
        : subscribe(authorityContext(db, catalog, fixture.options), upgrade);
      assert.deepEqual(result, payment);
      assert.deepInclude((yield* left.all(app.synza_customer))[0], {
        name: stage === "setup" ? "Retry" : "Winner",
      });
      assert.lengthOf(
        fixture.calls.filter((call) => call === send),
        1,
      );
      const pending = yield* left.all(app.synza_subscription.where({ phase: "pending" }));
      assert.deepStrictEqual(
        pending.map(({ id }) => id),
        [remote.pending_update?.metadata.synza_subscription_id],
      );
    }),
);

// @lat: [[allowance#Reset and lifecycle ordering]]
it.effect("serializes a competing Report against Fresh activation across Jazz clients", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { options, state, subscription, item } = checkout();
    const plans = [go, plus];
    const catalog = prepareCatalog(plans, "usd");
    const ctx = authorityContext(right, catalog, options);
    yield* publishCatalog(ctx, { approve: () => true });
    yield* saveCustomer(left, app, { id: "org" });
    yield* subscribe(ctx, start);
    const source = subscription.metadata.synza_subscription_id;
    expect((yield* report({ db: left, tables: app, plans }, usage)).success).toBe(true);
    Object.assign(subscription, {
      default_payment_method: {
        id: "pm_one",
        object: "payment_method",
        type: "card",
        customer: "cus_org",
      },
    });
    state.update = async (body) => {
      item.price.id = body.get("items[0][price]")!;
      subscription.metadata = {
        synza_subscription_id: body.get("metadata[synza_subscription_id]")!,
      };
      return Response.json({ ...subscription, pending_update: null, latest_invoice: null });
    };
    const compete = subscribe(ctx, upgrade).pipe(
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
    expect(yield* left.all(app.synza_entitlement.where({ subscriptionId: source }))).toMatchObject([
      { balance: 99n },
    ]);
  }),
);

async function setup(route: "direct" | "checkout" = "direct") {
  const fixture = await setupPlanChange();
  const { billing, item, subscription, calls, notices } = fixture;
  item.current_period_end = 4000000000;
  if (route === "checkout") {
    await billing.subscribe(input);
    fixture.pay();
    fixture.session.invoice = null;
    expect(await billing.subscribe(input)).toEqual(accepted);
  } else await billing.subscribe(start);
  await billing.report(usage);
  const source = subscription.metadata.synza_subscription_id;
  calls.length = 0;
  notices.length = 0;
  return { ...fixture, source, ...simulateReplacement(fixture) };
}

// @lat: [[subscription#New subscriptions#Plan selection]]
it("refuses a replacement if another Group acquired the same Plan during verification", async () => {
  const { billing, jazz, state, calls, notices, close } = await setup();
  const other = checkout();
  other.subscription.id = "sub_other";
  other.item.price.id = "price_plus";
  other.invoice.id = "in_other";
  other.invoice.parent.subscription_details.subscription = other.subscription.id;
  const host = createSynza({
    ...other.options,
    plans: [{ ...plus, group: "other" }],
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await host.publishCatalog({ approve: () => true });
    state.beforeSubscription = async () => {
      expect(await host.subscribe(upgrade)).toEqual(accepted);
    };
    await expect(billing.subscribe(upgrade)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls).not.toContain(send);
    expect(await jazz.db.all(app.synza_subscription.where({ phase: "pending" }))).toEqual([]);
    expect(
      (await billing.getCustomer({ id: "org" }))?.subscriptions.map((s) => s.planId).sort(),
    ).toEqual(["go", "plus"]);
    expect(notices).toEqual([]);
  } finally {
    await host.close();
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("does not dispatch an End for a successor discovered during cancellation", async () => {
  const { billing, apply, calls, close } = await setup();
  try {
    await billing.subscribe(upgrade);
    apply();
    await expect(billing.cancel({ customerId: "org", planId: "go" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(calls.filter((call) => call === send)).toHaveLength(1);
    expect(await billing.cancel({ customerId: "org", planId: "plus" })).toEqual({
      status: "scheduled",
    });
  } finally {
    await close();
  }
});

// @lat: [[subscription#New subscriptions#Activation]]
it("withholds an unrelated adjustment and refuses activation at the wrong Price", async () => {
  const { billing, remote, adjustment, apply, close, calls } = await setup();
  try {
    await billing.subscribe(upgrade);
    const details = adjustment.parent.subscription_details;
    const target = details.metadata;
    details.metadata = { synza_subscription_id: "other" };
    await expect(billing.subscribe(upgrade)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    details.metadata = target;
    apply();
    remote.items.data[0].price.id = "price_go";
    await expect(billing.subscribe(upgrade)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(calls.filter((call) => call === send)).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation]]
it("does not activate an unpaid replacement after Stripe resumes a paused subscription", async () => {
  const { billing, remote, adjustment, event, apply, close } = await setup();
  try {
    await billing.subscribe(upgrade);
    remote.status = "paused";
    await billing.handler(event("customer.subscription.paused", remote));
    apply();
    remote.status = "active";
    adjustment.status = "open";
    remote.cancel_at = 4100000000;
    await expect(billing.subscribe(upgrade)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions[0]).toMatchObject({
      planId: "go",
      cancellationScheduledFor: new Date(4100000000000),
    });
    await expect(billing.subscribe(upgrade)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect((await billing.check(usage)).allowed).toBe(false);
    adjustment.status = "paid";
    expect(await billing.subscribe(upgrade)).toEqual(accepted);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("continues the original purchase while past due without admitting a competitor", async () => {
  const { billing, remote, close, calls, notices } = await setup();
  try {
    await billing.subscribe(upgrade);
    remote.status = "past_due";
    expect(await billing.subscribe(upgrade)).toMatchObject({ status: "interaction_required" });
    await expect(billing.subscribe(start)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls.filter((call) => call === send)).toHaveLength(1);
    expect(notices).toEqual([]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[subscription#Change a Plan#Replacement allowances]]
it("replaces once and keeps Checkout attribution and spent target units", async () => {
  const {
    billing,
    state,
    apply,
    remote,
    calls,
    event,
    invoice,
    session,
    source,
    jazz,
    notices,
    close,
  } = await setup("checkout");
  try {
    const update = state.update;
    state.update = async (body) => {
      if (!body.has("items[0][price]")) return update(body);
      await update(body);
      apply();
      return Response.json(remote);
    };
    expect(await billing.subscribe(upgrade)).toEqual(accepted);
    expect(Object.fromEntries(state.request)).toMatchObject({
      "items[0][id]": "si_one",
      "items[0][price]": "price_plus",
      "billing_cycle_anchor[type]": "unchanged",
      payment_behavior: "pending_if_incomplete",
      proration_behavior: "always_invoice",
    });
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one", send]);
    expect(notices).toEqual(["customer.updated"]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
    await billing.report(usage);
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      { id: source, stripeCheckoutSessionId: session.id, stripeInvoiceId: null },
    ]);
    expect((await billing.handler(event("invoice.paid", invoice))).status).toBe(204);
    expect(
      (await billing.handler(event("customer.subscription.pending_update_applied", remote))).status,
    ).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    const target = remote.metadata.synza_subscription_id;
    expect(notices.filter((name) => name === "customer.updated")).toHaveLength(1);
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      {
        id: source,
        currentAssignmentId: target,
        replacementSubscriptionId: null,
        stripeInvoiceId: invoice.id,
      },
    ]);
    expect(
      await jazz.db.all(app.synza_activity_log.where({ subscriptionId: target })),
    ).toMatchObject([{ kind: "subscription.replaced", details: { sourceAssignmentId: source } }]);
    expect(await billing.cancel({ customerId: "org", planId: "plus" })).toEqual({
      status: "scheduled",
    });
  } finally {
    await close();
  }
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
// @lat: [[subscription#Change a Plan#Change timing]]
it("completes delayed applications only for verified predecessors of the bound assignment", async () => {
  const { options, state, remote, adjustment, apply, event, jazz, calls, notices, source, close } =
    await setup();
  const quarterly = <Id extends string>(id: Id, amount: number) =>
    plan({ ...plus, id, prices: [{ interval: "month", intervalCount: 3, amount }] });
  const price = state.price;
  Object.assign(state, {
    price(body: URLSearchParams) {
      const amount = body.get("unit_amount");
      return amount === "3000" || amount === "4000" ? `price_${amount}` : price(body);
    },
  });
  const billing = createSynza({
    ...options,
    plans: [...options.plans, plus, quarterly("pro", 30), quarterly("max", 40)],
    storage: { type: "host", load: () => ({ jazz, app }) },
    on: {
      "*": ({ event }) => {
        notices.push(event.name);
      },
    },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    const type = "customer.subscription.pending_update_applied";
    const original = structuredClone(remote);
    const delayed: Request[] = [];
    for (const planId of ["plus", "pro", "max"] as const) {
      const command = { ...upgrade, planId };
      adjustment.id = `in_change_${delayed.length}`;
      adjustment.payments.data[0].invoice = adjustment.id;
      adjustment.status = "open";
      expect(await billing.subscribe(command)).toMatchObject({ status: "interaction_required" });
      apply();
      delayed.push(event(type, remote, `evt_change_${delayed.length}`));
      expect(await billing.subscribe(command)).toEqual(accepted);
    }
    await billing.report(usage);
    const successor = remote.metadata.synza_subscription_id;
    const activity = await jazz.db.all(app.synza_activity_log);
    calls.length = notices.length = 0;

    for (const request of delayed.slice(0, 2)) {
      expect((await billing.handler(request.clone())).status).toBe(204);
      expect((await billing.handler(request)).status).toBe(204);
    }
    expect(await jazz.db.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "processed", attemptCount: 1 },
      { status: "processed", attemptCount: 1 },
    ]);
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one", "GET /v1/subscriptions/sub_one"]);
    // Expiry can name the original source. A replacement application cannot.
    expect(
      (await billing.handler(event("customer.subscription.pending_update_expired", original)))
        .status,
    ).toBe(204);
    expect((await billing.handler(event(type, original, "evt_wrong_role"))).status).toBe(503);
    const unknown = event(
      type,
      { ...remote, metadata: { synza_subscription_id: "00000000-0000-4000-8000-000000000099" } },
      "evt_unknown",
    );
    expect((await billing.handler(unknown.clone())).status).toBe(503);
    expect((await billing.handler(unknown)).status).toBe(503);
    expect(
      await jazz.db.all(app.synza_stripe_webhook_event.where({ stripeEventId: "evt_unknown" })),
    ).toMatchObject([{ status: "failed", attemptCount: 2, lastFailureCode: "ATTRIBUTION" }]);
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      { id: source, currentAssignmentId: successor, replacementSubscriptionId: null },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    expect(await jazz.db.all(app.synza_activity_log)).toEqual(activity);
    expect(notices).toEqual([]);

    // A predecessor cannot restore access or mask a current restriction.
    remote.status = "unpaid";
    const expiry = event("customer.subscription.pending_update_expired", original, "evt_restrict");
    expect((await billing.handler(expiry.clone())).status).toBe(204);
    expect((await billing.handler(expiry)).status).toBe(204);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(notices).toEqual(["customer.updated"]);
  } finally {
    await billing.close();
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("continues one payment, then closes only the verified expired selection", async () => {
  const { billing, remote, adjustment, calls, close, event, intent } = await setup();
  try {
    expect(await billing.subscribe(upgrade)).toMatchObject({
      status: "interaction_required",
      requiredAction: { paymentIntentId: intent.id },
    });
    adjustment.payments.data[0].payment.payment_intent.status = "requires_payment_method";
    expect(await billing.subscribe({ ...upgrade, forceCheckout: true })).toMatchObject({
      paymentUrl: adjustment.hosted_invoice_url,
    });
    await expect(billing.subscribe(annual)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    remote.pending_update = null;
    adjustment.status = "void";
    const expired = structuredClone(adjustment);
    expect((await billing.handler(event("invoice.voided", expired))).status).toBe(204);
    expect(calls.filter((c) => c === send)).toHaveLength(1);
    adjustment.id = "in_second";
    adjustment.payments.data[0].invoice = adjustment.id;
    adjustment.status = "open";
    expect(await billing.subscribe(upgrade)).toMatchObject({ status: "interaction_required" });
    await billing.handler(event("invoice.voided", expired, "evt_late"));
    expect(await billing.subscribe(upgrade)).toMatchObject({ status: "interaction_required" });
    expect(calls.filter((c) => c === send)).toHaveLength(2);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Change a Plan#Paid change admission]]
it("rejects forced Checkout for a replacement without contacting Stripe", async () => {
  const { billing, calls, close } = await setup();
  try {
    await expect(billing.subscribe({ ...upgrade, forceCheckout: true })).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    expect(calls).toEqual([]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Change a Plan#Paid change admission]]
it.each(["past_due", "trialing", "unpaid", "external pending update"])(
  "refuses replacement without mutation: %s",
  async (status) => {
    const { billing, remote, calls, close } = await setup();
    try {
      if (status === "external pending update") {
        Object.assign(remote, {
          pending_update: { metadata: { synza_subscription_id: "external" } },
        });
      } else remote.status = status;
      await expect(billing.subscribe(upgrade)).rejects.toMatchObject({ code: "CONFLICT" });
      if (status === "unpaid") expect((await billing.check(usage)).allowed).toBe(false);
      expect(calls).toContain("GET /v1/subscriptions/sub_one");
      expect(calls.every((c) => c.startsWith("GET"))).toBe(true);
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("does not repeat a lost update or infer expiry from absence or an unrelated void", async () => {
  const { billing, state, adjustment, remote, close, calls, source } = await setup();
  try {
    const update = state.update;
    state.update = async (body) => {
      await update(body);
      return Response.json({});
    };
    await expect(billing.subscribe(upgrade)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(await billing.subscribe(upgrade)).toMatchObject({ status: "interaction_required" });
    remote.pending_update = null;
    adjustment.status = "void";
    adjustment.parent.subscription_details.metadata = { synza_subscription_id: source };
    await expect(billing.subscribe(upgrade)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    expect(calls.filter((c) => c === send)).toHaveLength(1);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation]]
it("waits for application and preserves spending when a webhook wins the command race", async () => {
  const { billing, state, apply, adjustment, remote, close, calls, event, notices, jazz, source } =
    await setup();
  try {
    const update = state.update;
    state.update = async (body) => {
      const stale = await update(body);
      adjustment.status = "paid";
      expect((await billing.handler(event("invoice.paid", adjustment))).status).toBe(204);
      expect(await billing.subscribe(upgrade)).toEqual({ status: "pending", paymentUrl: null });
      expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      apply();
      expect((await billing.handler(event("customer.subscription.updated", remote))).status).toBe(
        204,
      );
      await billing.report(usage);
      return stale;
    };
    expect(await billing.subscribe(upgrade)).toEqual(accepted);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    expect(notices.filter((name) => name === "customer.updated")).toHaveLength(1);
    expect(
      await jazz.db.all(
        app.synza_activity_log.where({ subscriptionId: remote.metadata.synza_subscription_id }),
      ),
    ).toMatchObject([{ kind: "subscription.replaced", details: { sourceAssignmentId: source } }]);
    expect(calls.filter((c) => c === send)).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Change a Plan#Paid change admission]]
it.each(["past_due", "wrong price"])(
  "keeps End when the upgrade cannot be admitted: %s",
  async (reason) => {
    const { billing, calls, close, remote, item, jazz, source } = await setup();
    try {
      await billing.cancel({ customerId: "org", planId: "go" });
      const cutoff = new Date(item.current_period_end * 1000);
      if (reason === "past_due") remote.status = "past_due";
      else item.price.id = "price_other";
      calls.length = 0;
      await expect(billing.subscribe(upgrade)).rejects.toMatchObject({
        code: reason === "past_due" ? "CONFLICT" : "OUTCOME_UNKNOWN",
      });
      expect(calls).not.toContain(send);
      expect(remote.cancel_at_period_end).toBe(true);
      expect(await jazz.db.all(app.synza_subscription.where({ id: source }))).toMatchObject([
        { phase: "accepted", endedAt: null, accessEndsAt: cutoff },
      ]);
      expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
        { planId: "go", cancellationScheduledFor: cutoff },
      ]);
    } finally {
      await close();
    }
  },
);

// @lat: [[billingApi#Customer resolution]]
it("requires Resume on the assigned Plan before upgrading during End", async () => {
  const { billing, calls, close, jazz, options, remote } = await setup();
  let permitted = false;
  const actions: string[] = [];
  const host = createSynza({
    ...options,
    plans: [...options.plans, plus],
    storage: { type: "host", load: () => ({ jazz, app }) },
    identify: ({ action, input }) => {
      actions.push(`${action}:${"planId" in input ? input.planId : ""}`);
      if (action === "resume") return { id: permitted ? "org" : "other", name: "Ignored" };
      return { id: "org", name: "Selected" };
    },
  });
  const request = () =>
    host.handler(
      new Request(`${origin}/synza/api/subscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(upgrade),
      }),
    );
  try {
    await billing.subscribe({ customerId: "org", planId: "free" });
    calls.length = 0;
    expect((await request()).status).toBe(403);
    expect(actions).toEqual(["subscribe:plus", "resume:go"]);
    expect(calls).toEqual([]);
    expect(remote.cancel_at_period_end).toBe(true);
    // @lat: [[customer#Identify HTTP requests]]
    expect((await billing.getCustomer({ id: "org" }))?.name).toBe("Selected");
    expect(await billing.getCustomer({ id: "other" })).toBeNull();
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    permitted = true;
    expect(await (await request()).json()).toMatchObject({ status: "interaction_required" });
    expect(remote.cancel_at_period_end).toBe(false);
    expect(await billing.getCustomer({ id: "org" })).toMatchObject({
      name: "Selected",
      subscriptions: [{ planId: "go", cancellationScheduledFor: null }],
    });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await host.close();
    await close();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("keeps withdrawal and releases the selection on a definitive Price rejection", async () => {
  const { billing, state, close, notices } = await setup();
  try {
    await billing.cancel({ customerId: "org", planId: "go" });
    notices.length = 0;
    const update = state.update;
    let noticesAtPurchase: string[] | undefined;
    state.update = async (body) => {
      if (!body.has("items[0][price]")) return update(body);
      noticesAtPurchase = [...notices];
      return Response.json(
        {
          error: {
            type: "invalid_request_error",
            code: "resource_missing",
            param: "items[0][price]",
          },
        },
        { status: 400 },
      );
    };
    await expect(billing.subscribe(upgrade)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(noticesAtPurchase).toEqual([]);
    expect(notices).toEqual(["customer.updated"]);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "go", cancellationScheduledFor: null },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    state.update = update;
    expect(await billing.subscribe(upgrade)).toMatchObject({ status: "interaction_required" });
  } finally {
    await close();
  }
});

// @lat: [[subscription#Cancel and move to Free]]
it.each(["pending", "missing", "contradictory"] as const)(
  "reports End independently unless replacement evidence contradicts renewal (%s)",
  async (evidence) => {
    const { billing, jazz, state, remote, calls, item, source, close } = await setup();
    try {
      expect(await billing.subscribe(upgrade)).toMatchObject({ status: "interaction_required" });
      const target = remote.pending_update!.metadata.synza_subscription_id;
      if (evidence === "missing") {
        remote.pending_update = null;
        Object.assign(remote, { latest_invoice: null });
      }
      if (evidence === "contradictory") {
        const update = state.update;
        state.update = async (body) => {
          await update(body);
          // The pending update would clear the cancellation just confirmed on the source.
          return Response.json({
            ...remote,
            pending_update: { ...remote.pending_update, cancel_at_period_end: false },
          });
        };
      }
      calls.length = 0;
      const cancel = billing.cancel({ customerId: "org", planId: "go" });
      if (evidence === "contradictory")
        await expect(cancel).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
      else expect(await cancel).toEqual({ status: "scheduled" });

      expect(calls).toEqual(["GET /v1/subscriptions/sub_one", send]);
      expect(Object.fromEntries(state.request)).toEqual({ cancel_at_period_end: "true" });
      expect(
        await jazz.db.all(
          app.synza_stripe_subscription.include({
            replacement: app.synza_subscription.select("id", "phase"),
          }),
        ),
      ).toMatchObject([
        { currentAssignmentId: source, replacement: { id: target, phase: "pending" } },
      ]);
      expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
        { planId: "go", cancellationScheduledFor: new Date(item.current_period_end * 1000) },
      ]);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    } finally {
      await close();
    }
  },
);

// @lat: [[subscription#Cancel and move to Free]]
it("keeps the paid source bound when replacement evidence contradicts End", async () => {
  const { billing, jazz, remote, event, apply, source, notices, calls, close } = await setup();
  try {
    expect(await billing.subscribe(upgrade)).toMatchObject({ status: "interaction_required" });
    await billing.cancel({ customerId: "org", planId: "go" });
    notices.length = 0;
    calls.length = 0;
    apply();
    const target = remote.metadata.synza_subscription_id;
    remote.cancel_at = null;
    remote.cancel_at_period_end = false;
    const delivery = event("customer.subscription.updated", remote, "evt_change", "unrelated");
    const binding = () => jazz.db.all(app.synza_stripe_subscription);
    const replacements = () =>
      jazz.db.all(
        app.synza_activity_log.where({ kind: "subscription.replaced", subscriptionId: target }),
      );

    expect((await billing.handler(delivery.clone())).status).toBe(503);
    expect(await binding()).toMatchObject([
      { currentAssignmentId: source, replacementSubscriptionId: target },
    ]);
    expect(await replacements()).toEqual([]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(notices).toEqual(["customer.updated"]);

    remote.cancel_at = 4100000000;
    expect((await billing.handler(delivery.clone())).status).toBe(204);
    expect(await binding()).toMatchObject([
      { currentAssignmentId: target, replacementSubscriptionId: null },
    ]);
    await billing.report(usage);
    expect((await billing.handler(delivery)).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 199n });
    expect(await replacements()).toHaveLength(1);
    expect(notices).toEqual(["customer.updated", "customer.updated"]);
    expect(calls.some((call) => call.startsWith("POST"))).toBe(false);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("rejects Free during payment but preserves independent End on the successor", async () => {
  const { billing, state, remote, item, apply, close, event, calls, jazz } = await setup();
  try {
    const free = { customerId: "org", planId: "free" } as const;
    expect(await billing.subscribe(upgrade)).toMatchObject({ status: "interaction_required" });
    const before = await jazz.db.all(app.synza_subscription);
    calls.length = 0;
    await expect(billing.subscribe(free)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(calls).toEqual([]);
    expect(await jazz.db.all(app.synza_subscription)).toEqual(before);
    expect(await billing.cancel({ customerId: "org", planId: "go" })).toEqual({
      status: "scheduled",
    });
    expect(Object.fromEntries(state.request)).toEqual({ cancel_at_period_end: "true" });
    apply();
    remote.cancel_at = item.current_period_end = 4100000000;
    expect(
      (await billing.handler(event("customer.subscription.pending_update_applied", remote))).status,
    ).toBe(204);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "plus", cancellationScheduledFor: new Date(4100000000000) },
    ]);
    remote.status = "canceled";
    expect((await billing.handler(event("customer.subscription.deleted", remote))).status).toBe(
      204,
    );
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "free", phase: "assigned" },
    ]);
  } finally {
    await close();
  }
});
