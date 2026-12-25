import { expect, it } from "vitest";

import { app } from "#jazz/bindings/jazz.generated.ts";
import type { SynzaStripeSubscription } from "#jazz/bindings/jazz.generated.ts";

import { accepted, input, setupPlanChange, simulateReplacement, usage } from "../api/checkout.ts";

const direct = { ...input, forceCheckout: false };
const unknown = { code: "OUTCOME_UNKNOWN" };

// @lat: [[subscription#New subscriptions#Activation]]
// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.each(["command", "delivery"])(
  "preserves paid consumption when the %s wins Checkout activation",
  async (winner) => {
    const {
      billing,
      observer: db,
      pay,
      event,
      state,
      calls,
      notices,
      close,
    } = await setupPlanChange();
    try {
      calls.length = 0;
      await billing.subscribe(input);
      const session = pay();
      expect(await billing.report({ ...usage, amount: 6 })).toEqual({
        success: true,
        consumed: 6n,
      });
      const [source] = await db.all(app.synza_entitlement);
      expect(source.balance).toBe(4n);
      notices.length = 0;
      const command = async () => {
        expect(await billing.subscribe(input)).toEqual(accepted);
      };
      const delivery = async () => {
        expect((await billing.handler(event())).status).toBe(204);
      };
      const snapshot = async () => ({
        assignments: await db.all(app.synza_subscription.orderBy("id")),
        grants: await db.all(app.synza_entitlement.orderBy("id")),
        activity: await db.all(app.synza_activity_log.orderBy("id")),
      });
      let activated: Awaited<ReturnType<typeof snapshot>> | undefined;
      state.beforeSubscription = async () => {
        state.beforeSubscription = async () => {};
        await (winner === "command" ? command() : delivery());
        expect(await billing.report({ ...usage, amount: 17 })).toEqual({
          success: true,
          consumed: 17n,
        });
        activated = await snapshot();
      };
      if (winner === "command") {
        // @lat: [[webhookProcessing#Concurrency and ordering]]
        expect((await billing.handler(event())).ok).toBe(false);
        expect(await db.all(app.synza_stripe_webhook_event)).toMatchObject([
          { status: "failed", attemptCount: 1, processedAt: null },
        ]);
        expect(await snapshot()).toEqual(activated);
        await delivery();
      } else await command();
      const result = await snapshot();
      expect(result).toEqual(activated);
      const id = session.client_reference_id;
      expect(result.assignments).toHaveLength(2);
      const paid = result.assignments.find((row) => row.id === id)!;
      expect(paid).toMatchObject({
        phase: "accepted",
        sourceAssignmentId: source.subscriptionId,
        endedAt: null,
      });
      expect(paid.activatedAt).toBeInstanceOf(Date);
      expect(result.assignments.find((row) => row.id === source.subscriptionId)?.endedAt).toEqual(
        paid.activatedAt,
      );
      expect(result.grants).toHaveLength(2);
      expect(result.grants).toContainEqual(source);
      expect(result.grants.find((row) => row.subscriptionId === id)?.balance).toBe(83n);
      expect(result.activity.filter((row) => row.kind === "subscription.replaced")).toMatchObject([
        { subscriptionId: id },
      ]);
      expect(await db.all(app.synza_stripe_subscription)).toMatchObject([
        {
          id,
          currentAssignmentId: id,
          stripeCheckoutSessionId: session.id,
          stripeSubscriptionId: session.subscription,
          stripeStartInvoiceId: session.invoice,
        },
      ]);
      const receipts = await db.all(app.synza_stripe_webhook_event);
      expect(receipts).toMatchObject([
        { status: "processed", attemptCount: winner === "command" ? 2 : 1, lastFailureCode: null },
      ]);
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([
        "POST /v1/customers",
        "POST /v1/checkout/sessions",
      ]);
      const before = [...calls];
      await delivery();
      await command();
      expect(calls).toEqual(before);
      expect(await snapshot()).toEqual(result);
      expect(await db.all(app.synza_stripe_webhook_event)).toEqual(receipts);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 83n });
      expect(notices).toEqual(["customer.updated"]);
    } finally {
      await close();
    }
  },
);
type Fixture = Awaited<ReturnType<typeof setupPlanChange>>;

// @lat: [[boundaries#Failures and diagnostics]]
it("keeps the Invoice read failure when another Start reference wins retention", async () => {
  const { billing, observer: db, state, event, subscription, close } = await setupPlanChange();
  try {
    state.lost = true;
    await expect(billing.subscribe(direct)).rejects.toMatchObject(unknown);
    state.failInvoice = true;
    const links = app.synza_stripe_subscription;
    const [row] = await db.all(links);
    state.beforeSubscription = async () => {
      const write = await db.serializableTransaction((tx) =>
        tx.update(links, row.id, { stripeSubscriptionId: "sub_other" }),
      );
      await write.wait();
    };
    const response = await billing.handler(event("customer.subscription.created", subscription));
    expect(response.ok).toBe(false);
    expect(await db.all(links)).toMatchObject([
      { stripeSubscriptionId: "sub_other", currentAssignmentId: null },
    ]);
    expect(await db.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", lastFailureCode: "PROVIDER_READ" },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
it("keeps attribution failure when restriction evidence becomes stale", async () => {
  const {
    billing,
    observer: db,
    state,
    event,
    subscription,
    invoice,
    notices,
    close,
  } = await setupPlanChange();
  try {
    await billing.subscribe(direct);
    notices.length = 0;
    subscription.status = "unpaid";
    const links = app.synza_stripe_subscription;
    const [row] = await db.all(links);
    state.beforeSubscription = async () => {
      const write = await db.serializableTransaction((tx) =>
        tx.update(links, row.id, { observationRevision: row.observationRevision + 1 }),
      );
      await write.wait();
    };
    const response = await billing.handler(
      event("invoice.payment_failed", { ...invoice, id: "in_other", status: "open" }),
    );
    expect(response.status).toBe(500);
    expect(await db.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", lastFailureCode: "ATTRIBUTION" },
    ]);
    expect((await billing.check(usage)).allowed).toBe(true);
    expect(notices).toEqual([]);
  } finally {
    await close();
  }
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
for (const command of [direct, input]) {
  const route = command.forceCheckout ? "Checkout" : "Direct";
  // @lat: [[stripe#Operation identity and correlation]]
  it.each(["owned", "other Subscription", "recreated Customer"])(
    `${route} checks retained ownership on deletion: %s`,
    async (path) => {
      const {
        billing,
        observer: db,
        state,
        subscription,
        event,
        pay,
        calls,
        close,
      } = await setupPlanChange();
      try {
        if (command.forceCheckout) {
          await billing.subscribe(command);
          pay();
          subscription.status = "paused";
          await expect(billing.subscribe(command)).rejects.toMatchObject(unknown);
        } else {
          state.failInvoice = true;
          await expect(billing.subscribe(command)).rejects.toMatchObject(unknown);
          state.failInvoice = false;
        }
        const [original] = await db.all(app.synza_stripe_subscription);
        expect(original.stripeSubscriptionId).toBe(subscription.id);
        subscription.status = "active";
        const deleted = {
          ...subscription,
          status: "canceled",
          id: path === "other Subscription" ? "sub_other" : subscription.id,
        };
        const send = () => billing.handler(event("customer.subscription.deleted", deleted));
        let activity = await db.all(app.synza_activity_log.orderBy("id"));
        calls.length = 0;
        state.beforeSubscription = async () => {
          state.beforeSubscription = async () => {};
          if (path === "recreated Customer") {
            await billing.deleteCustomer({ id: "org" });
            await billing.upsertCustomer({ id: "org" });
            activity = await db.all(app.synza_activity_log.orderBy("id"));
          }
          state.failSubscription = true;
          expect((await send()).ok).toBe(false);
        };
        if (path === "other Subscription")
          expect(await billing.subscribe(command)).toEqual(accepted);
        else {
          await expect(billing.subscribe(command)).rejects.toMatchObject(
            path === "recreated Customer" ? { code: "CONFLICT" } : unknown,
          );
          expect(await db.all(app.synza_activity_log.orderBy("id"))).toEqual(activity);
          expect(await billing.report(usage)).toEqual({ success: true, consumed: 1n });
          expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
          if (path === "recreated Customer")
            expect(await db.all(app.synza_stripe_subscription)).toEqual([]);
          else
            expect(await db.all(app.synza_stripe_subscription)).toEqual([
              { ...original, observationRevision: original.observationRevision + 1 },
            ]);
        }
        expect(await db.all(app.synza_stripe_webhook_event)).toMatchObject([
          { status: "failed", processedAt: null },
        ]);
        expect(calls.filter((c) => c.startsWith("POST"))).toEqual([]);
      } finally {
        await close();
      }
    },
  );
  // @lat: [[webhookProcessing#Concurrency and ordering]]
  it.each(["command", "delivery", "foreign Customer", "foreign selection"])(
    `${route} orders signed deletion before a failed read: %s`,
    async (path) => {
      const { billing, observer, state, subscription, pay, calls, event, close } =
        await setupPlanChange();
      try {
        const delivery = path === "delivery";
        if (command.forceCheckout) {
          await billing.subscribe(command);
          pay();
        } else if (delivery) {
          state.lost = true;
          await expect(billing.subscribe(command)).rejects.toMatchObject(unknown);
        }
        const before = await observer.all(app.synza_activity_log);
        const grants = await observer.all(app.synza_entitlement.orderBy("id"));
        const hook = command.forceCheckout || delivery ? "beforeSubscription" : "beforeReturn";
        state[hook] = async () => {
          state[hook] = async () => {};
          const deleted = structuredClone(subscription);
          deleted.status = "canceled";
          if (path === "foreign Customer") deleted.customer = "cus_other";
          if (path === "foreign selection") deleted.metadata.synza_subscription_id = "other";
          state.failSubscription = true;
          expect((await billing.handler(event("customer.subscription.deleted", deleted))).ok).toBe(
            false,
          );
        };
        if (path.startsWith("foreign")) {
          expect(await billing.subscribe(command)).toEqual(accepted);
          expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
        } else {
          if (delivery) {
            const request = command.forceCheckout
              ? event()
              : event("customer.subscription.created", subscription);
            expect((await billing.handler(request)).ok).toBe(false);
          } else await expect(billing.subscribe(command)).rejects.toMatchObject(unknown);
          expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
            {
              currentAssignmentId: null,
              stripeSubscriptionId: null,
              stripeStartInvoiceId: null,
              stripeCheckoutSessionId: command.forceCheckout ? "cs_one" : null,
            },
          ]);
          expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
          expect(await observer.all(app.synza_activity_log)).toEqual(before);
          expect(await billing.report(usage)).toEqual({ success: true, consumed: 1n });
          expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
        }
        const receipts = await observer.all(app.synza_stripe_webhook_event);
        expect(receipts).toHaveLength(delivery ? 2 : 1);
        for (const receipt of receipts)
          expect(receipt).toMatchObject({ status: "failed", processedAt: null });
        expect(
          calls.filter(
            (c) => c.startsWith("POST /v1/subscriptions") || c.startsWith("POST /v1/checkout"),
          ),
        ).toHaveLength(1);
      } finally {
        await close();
      }
    },
  );
  it.each(["past_due", "unpaid", "canceled", "deleted", "paused", "cutoff", "incomplete"])(
    `${route} rejects an older active Start after %s`,
    async (status) => {
      const { billing, observer, state, subscription, pay, calls, event, notices, close } =
        await setupPlanChange();
      try {
        if (command.forceCheckout) {
          await billing.subscribe(command);
          pay();
        }
        notices.length = 0;
        const before = await observer.all(app.synza_activity_log);
        const hook = command.forceCheckout ? "beforeSubscription" : "beforeReturn";
        const type = status === "deleted" || status === "paused" ? status : "updated";
        const deliver = () => billing.handler(event(`customer.subscription.${type}`, subscription));
        let response: number | undefined;
        state[hook] = async () => {
          state[hook] = async () => {};
          if (status === "cutoff") subscription.cancel_at = 100;
          else subscription.status = status === "deleted" ? "canceled" : status;
          response = (await deliver()).status;
        };
        await expect(billing.subscribe(command)).rejects.toMatchObject(unknown);
        expect(response).toBe(status === "incomplete" ? 204 : 503);
        expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
        expect(await observer.all(app.synza_activity_log)).toEqual(before);
        expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
          { currentAssignmentId: null, stripeSubscriptionId: subscription.id },
        ]);
        expect(notices).toEqual([]);
        if (status === "past_due") {
          subscription.status = "active";
          expect((await deliver()).status).toBe(204);
          await billing.report(usage);
          expect((await deliver()).status).toBe(204);
          expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
          expect(notices).toEqual(["customer.updated"]);
        }
        const path = command.forceCheckout ? "checkout/sessions" : "subscriptions";
        expect(calls.filter((call) => call === `POST /v1/${path}`)).toHaveLength(1);
      } finally {
        await close();
      }
    },
  );
}

// @lat: [[webhookProcessing#Concurrency and ordering]]
it("an unavailable Invoice does not contradict the creator's active Start", async () => {
  const { billing, state, event, subscription, observer, calls, close } = await setupPlanChange();
  try {
    let response: number | undefined;
    state.beforeReturn = async () => {
      state.failInvoice = true;
      response = (await billing.handler(event("customer.subscription.created", subscription)))
        .status;
    };
    expect(await billing.subscribe(direct)).toEqual(accepted);
    expect(response).toBe(503);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed" },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[storage#Acceptance composition]]
it.each([
  { evidence: "current", code: "INTERNAL_ERROR", diagnostic: "LOCAL_ACCEPTANCE" },
  { evidence: "superseded", code: "OUTCOME_UNKNOWN", diagnostic: "INVALID_EVIDENCE" },
  { evidence: "claimed Invoice", code: "OUTCOME_UNKNOWN", diagnostic: "INVALID_EVIDENCE" },
])(
  "checks $evidence Start evidence before a failing grant",
  async ({ evidence, code, diagnostic }) => {
    const {
      billing,
      observer: db,
      invoice,
      subscription,
      state,
      event,
      calls,
      notices,
      close,
    } = await setupPlanChange();
    try {
      await billing.report(usage);
      state.failInvoice = true;
      await expect(billing.subscribe(direct)).rejects.toMatchObject(unknown);
      state.failInvoice = false;
      const links = app.synza_stripe_subscription;
      const [binding] = await db.all(links);
      const [target] = await db.all(app.synza_subscription.where({ id: binding.id }));
      const features = app.synza_plan_feature;
      const [{ id: _id, ...copy }] = await db.all(
        features.where({ planVersionId: target.planVersionId }),
      );
      const duplicate = await db.serializableTransaction((tx) => tx.insert(features, copy));
      await duplicate.wait();
      if (evidence === "claimed Invoice") {
        const claim = await db.serializableTransaction((tx) =>
          tx.insert(links, {
            stripeCustomerMappingId: binding.stripeCustomerMappingId,
            paymentRoute: "direct",
            stripeSubscriptionId: "sub_other",
            stripeReplacementInvoiceId: invoice.id,
          }),
        );
        await claim.wait();
      }
      let revision = binding.observationRevision;
      if (evidence === "superseded") {
        state.beforeSubscription = async () => {
          revision++;
          const update = await db.serializableTransaction((tx) =>
            tx.update(links, binding.id, { observationRevision: revision }),
          );
          await update.wait();
        };
      }
      const snapshot = async () => ({
        assignments: await db.all(app.synza_subscription.orderBy("id")),
        grants: await db.all(app.synza_entitlement.orderBy("id")),
        activity: await db.all(app.synza_activity_log.orderBy("id")),
      });
      const before = await snapshot();
      notices.length = 0;
      await expect(billing.subscribe(direct)).rejects.toMatchObject({ code });
      const send = () => billing.handler(event("customer.subscription.created", subscription));
      expect((await send()).ok).toBe(false);
      expect(await db.all(app.synza_stripe_webhook_event)).toMatchObject([
        { status: "failed", processedAt: null, lastFailureCode: diagnostic },
      ]);
      expect(await snapshot()).toEqual(before);
      if (evidence === "superseded") expect(revision).toBe(binding.observationRevision + 2);
      expect(await db.all(links.where({ id: binding.id }))).toEqual([
        { ...binding, observationRevision: revision },
      ]);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
      expect(notices).toEqual([]);
      if (evidence === "current") {
        const repair = await db.serializableTransaction((tx) =>
          tx.delete(features, duplicate.value.id),
        );
        await repair.wait();
        expect((await send()).status).toBe(204);
        expect((await send()).status).toBe(204);
        expect(await db.all(links)).toMatchObject([
          { stripeStartInvoiceId: invoice.id, currentAssignmentId: target.id },
        ]);
        expect(notices).toEqual(["customer.updated"]);
      }
      expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
    } finally {
      await close();
    }
  },
);

// @lat: [[stripe#Verification by operation]]
it("does not claim a lost Direct Start from matching metadata and the wrong Price", async () => {
  const { billing, state, event, subscription, item, observer, close } = await setupPlanChange();
  try {
    state.lost = true;
    await expect(billing.subscribe(direct)).rejects.toMatchObject(unknown);
    item.price.id = "price_other";
    expect((await billing.handler(event("customer.subscription.created", subscription))).ok).toBe(
      false,
    );
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeSubscriptionId: null, currentAssignmentId: null },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation]]
it("retains a lost Direct Start when delivery cannot verify the Invoice", async () => {
  const { billing, state, event, subscription, observer, calls, close } = await setupPlanChange();
  try {
    state.lost = true;
    await expect(billing.subscribe(direct)).rejects.toMatchObject(unknown);
    state.failInvoice = true;
    const deliver = () => billing.handler(event("customer.subscription.created", subscription));
    expect((await deliver()).status).toBe(503);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", processedAt: null },
    ]);
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      {
        stripeSubscriptionId: subscription.id,
        stripeStartInvoiceId: null,
        currentAssignmentId: null,
      },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    state.hidden = true;
    state.failInvoice = false;
    expect(await billing.subscribe(direct)).toEqual(accepted);
    expect((await deliver()).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    expect(calls).not.toContain("GET /v1/subscriptions");
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation]]
const conflicts: Record<string, (fixture: Fixture) => void> = {
  "missing cancel_at": ({ subscription }) => {
    Reflect.deleteProperty(subscription, "cancel_at");
  },
  "missing cancel_at_period_end": ({ subscription }) => {
    Reflect.deleteProperty(subscription, "cancel_at_period_end");
  },
  Customer: ({ subscription }) => {
    subscription.customer = "cus_other";
  },
  currency: ({ subscription }) => {
    subscription.currency = "eur";
  },
  Price: ({ item }) => {
    item.price.id = "price_other";
  },
  quantity: ({ item }) => {
    item.quantity = 2;
  },
  period: ({ item }) => {
    item.current_period_end = item.current_period_start;
  },
  "extra item": ({ subscription, item }) => {
    subscription.items.data.push({ ...item, id: "si_other" });
  },
  "Invoice Customer": ({ invoice }) => {
    invoice.customer = "cus_other";
  },
  "Invoice parent": ({ invoice }) => {
    invoice.parent.subscription_details.subscription = "sub_other";
  },
  "Invoice currency": ({ invoice }) => {
    invoice.currency = "eur";
  },
  "Invoice selection": ({ invoice }) => {
    invoice.parent.subscription_details.metadata = { synza_subscription_id: "other" };
  },
  "renewal Invoice": ({ invoice }) => {
    invoice.billing_reason = "subscription_cycle";
  },
};

// @lat: [[stripe#Operation identity and correlation]]
it.each(["creation", "recovery"])("rejects an adjustment Invoice during Start %s", async (path) => {
  const { billing, observer: db, state, invoice, calls, close } = await setupPlanChange();
  try {
    const table = app.synza_stripe_subscription;
    let original: SynzaStripeSubscription | undefined;
    const claim = async () => {
      const [start] = await db.all(table);
      const inserted = await db.serializableTransaction((tx) =>
        tx.insert(table, {
          stripeCustomerMappingId: start.stripeCustomerMappingId,
          paymentRoute: "direct",
          stripeSubscriptionId: "sub_other",
          stripeReplacementInvoiceId: invoice.id,
        }),
      );
      original = await inserted.wait();
    };
    if (path === "creation") state.beforeReturn = claim;
    else {
      state.failInvoice = true;
      await expect(billing.subscribe(direct)).rejects.toMatchObject(unknown);
      state.failInvoice = false;
      await claim();
    }
    await expect(billing.subscribe(direct)).rejects.toMatchObject(unknown);
    expect(await db.all(table.where({ stripeStartInvoiceId: invoice.id }))).toEqual([]);
    expect(await db.all(table.where({ stripeReplacementInvoiceId: invoice.id }))).toEqual([
      original,
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it.each(Object.entries(conflicts))("refuses conflicting Start evidence: %s", async (_, change) => {
  const fixture = await setupPlanChange();
  const { billing, close, calls } = fixture;
  try {
    const customer = { id: input.customerId };
    const before = await billing.getCustomer(customer);
    change(fixture);
    await expect(billing.subscribe(direct)).rejects.toMatchObject(unknown);
    expect((await billing.getCustomer(customer))?.subscriptions).toEqual(before?.subscriptions);
    expect(calls).not.toContain("GET /v1/invoices");
    expect(calls).not.toContain("GET /v1/subscriptions");
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("refuses conflicting creation Invoice links on the settled Session and Subscription", async () => {
  const { billing, pay, session, close } = await setupPlanChange();
  try {
    await billing.subscribe(input);
    pay();
    session.invoice = "in_other";
    await expect(billing.subscribe(input)).rejects.toMatchObject(unknown);
    session.invoice = "in_one";
    expect(await billing.subscribe(input)).toEqual(accepted);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("does not release a Start when an SDK retry reports a missing Price", async () => {
  const { state, billing, close, calls } = await setupPlanChange();
  try {
    state.retry = true;
    state.refuseDirect = true;
    await expect(billing.subscribe(direct)).rejects.toMatchObject(unknown);
    await expect(billing.subscribe({ ...direct, planId: "plus" })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(2);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it("keeps an upgrade pending when an SDK retry reports a missing Price", async () => {
  const fixture = await setupPlanChange();
  const { billing, item, observer, state, close } = fixture;
  try {
    item.current_period_end = 2100000000;
    simulateReplacement(fixture);
    await billing.subscribe(direct);
    let attempts = 0;
    state.update = async () => {
      if (++attempts === 1) return Response.json({ error: { type: "api_error" } }, { status: 500 });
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
    await expect(
      billing.subscribe({ customerId: "org", planId: "plus", interval: "month", intervalCount: 3 }),
    ).rejects.toMatchObject(unknown);
    expect(attempts).toBe(2);
    const [pending] = await observer.all(app.synza_subscription.where({ phase: "pending" }));
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { replacementSubscriptionId: pending.id },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it("permits a new purchase after a definitive Price refusal", async () => {
  const { state, billing, close, calls } = await setupPlanChange();
  try {
    state.refuseDirect = true;
    await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "CONFLICT" });
    state.refuseDirect = false;
    expect(await billing.subscribe(direct)).toEqual(accepted);
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(2);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("uses a retained Invoice to locate the Subscription before listing Customer history", async () => {
  const { billing, calls, observer, invoice, subscription, close } = await setupPlanChange();
  try {
    subscription.status = "incomplete";
    invoice.status = "open";
    expect((await billing.subscribe(direct)).status).toBe("interaction_required");
    const [binding] = await observer.all(app.synza_stripe_subscription);
    expect(binding.stripeStartInvoiceId).toBe(invoice.id);
    const write = await observer.serializableTransaction((tx) =>
      tx.update(app.synza_stripe_subscription, binding.id, { stripeSubscriptionId: null }),
    );
    await write.wait();
    subscription.status = "active";
    invoice.status = "paid";
    expect(await billing.subscribe(direct)).toEqual(accepted);
    expect(calls).not.toContain("GET /v1/subscriptions");
    expect(calls).toContain("GET /v1/invoices/in_one");
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("continues the original open Invoice when latest_invoice is a paid renewal", async () => {
  const { subscription, billing, invoice, close, calls } = await setupPlanChange();
  try {
    subscription.status = "incomplete";
    invoice.status = "open";
    const initial = await billing.subscribe(direct);
    expect(initial.status).toBe("interaction_required");
    subscription.status = "active";
    subscription.latest_invoice = {
      ...invoice,
      id: "in_renewal",
      billing_reason: "subscription_cycle",
      status: "paid",
    };
    expect(await billing.subscribe(direct)).toEqual(initial);
    expect(calls).toContain("GET /v1/invoices/in_one");
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation]]
it("refuses a settled Session when the current Subscription belongs to a different Customer", async () => {
  const { billing, subscription, pay, close, calls } = await setupPlanChange();
  try {
    await billing.subscribe(input);
    pay();
    subscription.customer = "cus_other";
    await expect(billing.subscribe(input)).rejects.toMatchObject(unknown);
    expect((await billing.getCustomer({ id: input.customerId }))?.subscriptions).toMatchObject([
      { planId: "free" },
    ]);
    expect(calls.filter((call) => call === "POST /v1/checkout/sessions")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it.each([input, direct])(
  "checks all pages after a lost response (Checkout: $forceCheckout)",
  async (command) => {
    const { billing, calls, state, close } = await setupPlanChange();
    try {
      state.lost = true;
      await expect(billing.subscribe(command)).rejects.toMatchObject(unknown);
      state.ambiguous = true;
      const path = command.forceCheckout ? "/v1/checkout/sessions" : "/v1/subscriptions";
      await expect(billing.subscribe(command)).rejects.toMatchObject(unknown);
      expect(calls.filter((call) => call === `GET ${path}`)).toHaveLength(2);
      state.ambiguous = false;
      state.hidden = true;
      await expect(billing.subscribe(command)).rejects.toMatchObject(unknown);
      state.hidden = false;
      expect((await billing.subscribe(command)).status).toBe(
        command.forceCheckout ? "interaction_required" : "accepted",
      );
      expect(calls.filter((call) => call === `POST ${path}`)).toHaveLength(1);
    } finally {
      await close();
    }
  },
);

// @lat: [[stripe#Verification by operation]]
it("keeps the Direct Subscription when the creation Invoice read fails", async () => {
  const { billing, observer, subscription, calls, state, close } = await setupPlanChange();
  try {
    const grants = await observer.all(app.synza_entitlement);
    state.failInvoice = true;
    await expect(billing.subscribe(direct)).rejects.toMatchObject(unknown);
    expect((await billing.getCustomer({ id: input.customerId }))?.subscriptions).toMatchObject([
      { planId: "free" },
    ]);
    expect(await observer.all(app.synza_entitlement)).toEqual(grants);
    expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeSubscriptionId: subscription.id, currentAssignmentId: null },
    ]);
    state.failInvoice = false;
    state.hidden = true;
    expect(await billing.subscribe(direct)).toEqual(accepted);
    expect(calls).not.toContain("GET /v1/subscriptions");
    expect(calls.filter((call) => call === "POST /v1/subscriptions")).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation]]
it("waits for Checkout settlement even with a paid creation Invoice", async () => {
  const { billing, calls, pay, session, close } = await setupPlanChange();
  try {
    expect((await billing.subscribe(input)).status).toBe("interaction_required");
    pay();
    session.payment_status = "unpaid";
    expect((await billing.subscribe(input)).status).toBe("pending");
    session.payment_status = "paid";
    expect(await billing.subscribe(input)).toEqual(accepted);
    expect(calls.filter((call) => call === "POST /v1/checkout/sessions")).toHaveLength(1);
  } finally {
    await close();
  }
});
