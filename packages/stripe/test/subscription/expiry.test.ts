import { Effect, Option, Predicate } from "effect";
import { Jazz, JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";
import { expect, it } from "vitest";

import { app } from "#jazz/bindings/jazz.generated.ts";

import { prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { accepted, input, setupPlanChange, usage } from "../api/checkout.ts";

const direct = { ...input, forceCheckout: false };

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it("rolls back a recovered creation Invoice link when completion fails", async () => {
  const { billing, observer, options, subscription, invoice, state, event, close } =
    await setupPlanChange();
  const db = Jazz.fromDb(observer);
  try {
    state.failInvoice = true;
    subscription.status = "incomplete";
    invoice.status = "open";
    await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "OUTCOME_UNKNOWN" });
    subscription.status = "incomplete_expired";
    invoice.status = "void";
    await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "PAYMENT_REQUIRED" });
    state.failInvoice = false;
    const links = app.synza_stripe_subscription;
    const [original] = await observer.all(links);
    expect(original).toMatchObject({
      stripeSubscriptionId: subscription.id,
      stripeStartInvoiceId: null,
    });
    const rejection = new JazzError({ operation: "insert", cause: "receipt rejected" });
    const database: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction((tx) =>
          body({
            ...tx,
            insert: (table, values) => {
              if (
                Object.is(table, app.synza_stripe_webhook_event) &&
                Predicate.hasProperty(values, "status") &&
                values.status === "processed"
              )
                return tx.one(links.where({ id: original.id })).pipe(
                  Effect.flatMap((row) => {
                    expect(Option.getOrThrow(row).stripeStartInvoiceId).toBe(invoice.id);
                    return Effect.fail(rejection);
                  }),
                );
              return tx.insert(table, values);
            },
          }),
        ),
    };
    const send = () => event("customer.subscription.updated", subscription);
    const provider = options.provider.connect(database, app, prepareCatalog(options.plans, "usd"));
    expect(await Effect.runPromise(Effect.flip(provider.webhook(send(), () => Effect.void)))).toBe(
      rejection,
    );
    expect(await observer.all(links)).toEqual([original]);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", processedAt: null },
    ]);
    expect((await billing.handler(send())).status).toBe(204);
    expect(await observer.all(links)).toEqual([{ ...original, stripeStartInvoiceId: invoice.id }]);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "processed", attemptCount: 2, lastFailureCode: null },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.each([direct, input])(
  "releases only the expired reservation (Checkout: $forceCheckout)",
  async (command) => {
    const { billing, observer, subscription, invoice, session, calls, close } =
      await setupPlanChange();
    try {
      await billing.report(usage);
      subscription.status = "incomplete";
      invoice.status = "open";
      expect((await billing.subscribe(command)).status).toBe("interaction_required");
      const [original] = await observer.all(app.synza_stripe_subscription);
      const competing = { ...direct, planId: "plus", interval: "month" } as const;
      await expect(billing.subscribe(competing)).rejects.toMatchObject({ code: "CONFLICT" });
      if (command.forceCheckout) session.status = "expired";
      else {
        subscription.status = "incomplete_expired";
        invoice.status = "void";
      }
      await expect(billing.subscribe(command)).rejects.toMatchObject({ code: "PAYMENT_REQUIRED" });
      expect(await observer.all(app.synza_subscription.where({ id: original.id }))).toMatchObject([
        { phase: "closed", activatedAt: null },
      ]);
      expect(await observer.all(app.synza_stripe_subscription)).toEqual([original]);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
      expect(
        await observer.all(app.synza_activity_log.where({ kind: "subscription.replaced" })),
      ).toEqual([]);
      Object.assign(subscription, { id: "sub_next", status: "active" });
      subscription.items.data[0].price.id = "price_plus";
      Object.assign(invoice, { id: "in_next", status: "paid" });
      invoice.parent.subscription_details.subscription = subscription.id;
      expect(await billing.subscribe(competing)).toEqual(accepted);
      const [next] = await observer.all(
        app.synza_subscription.where({ phase: "accepted", endedAt: null }),
      );
      expect(next.id).not.toBe(original.id);
      expect(
        await observer.all(app.synza_stripe_subscription.where({ id: next.id })),
      ).toMatchObject([
        {
          currentAssignmentId: next.id,
          stripeSubscriptionId: "sub_next",
          stripeStartInvoiceId: "in_next",
        },
      ]);
      expect((await billing.check(usage)).balance).toEqual({ remaining: 200n });
      expect(
        calls.filter(
          (call) => call === "POST /v1/subscriptions" || call === "POST /v1/checkout/sessions",
        ),
      ).toHaveLength(2);
    } finally {
      await close();
    }
  },
);

// @lat: [[webhookProcessing#Concurrency and ordering]]
it("completes a delayed matching closure without changing the successor", async () => {
  const {
    billing,
    observer: db,
    subscription,
    invoice,
    event,
    notices,
    calls,
    close,
  } = await setupPlanChange();
  try {
    subscription.status = "incomplete";
    invoice.status = "open";
    await billing.subscribe(direct);
    const delayed = structuredClone(subscription);
    subscription.status = "incomplete_expired";
    invoice.status = "void";
    await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "PAYMENT_REQUIRED" });
    const expired = structuredClone(subscription);
    subscription.id = "sub_next";
    subscription.status = "active";
    invoice.id = "in_next";
    invoice.status = "paid";
    invoice.parent.subscription_details.subscription = subscription.id;
    expect(await billing.subscribe(direct)).toEqual(accepted);
    await billing.report(usage);
    Object.assign(subscription, expired);
    const snapshot = async () => ({
      assignments: await db.all(app.synza_subscription.orderBy("id")),
      bindings: await db.all(app.synza_stripe_subscription.orderBy("id")),
      activity: await db.all(app.synza_activity_log.orderBy("id")),
      grants: await db.all(app.synza_entitlement.orderBy("id")),
    });
    const before = await snapshot();
    notices.length = 0;
    calls.length = 0;
    const send = () => billing.handler(event("customer.subscription.updated", delayed));
    expect((await send()).status).toBe(204);
    expect((await send()).status).toBe(204);
    expect(await db.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "processed", attemptCount: 1, lastFailureCode: null },
    ]);
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
    expect(await snapshot()).toEqual(before);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(notices).toEqual([]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("does not acknowledge conflicting financial evidence or lifecycle work for a closed Start", async () => {
  const { billing, observer, subscription, invoice, event, close } = await setupPlanChange();
  try {
    subscription.status = "incomplete";
    invoice.status = "open";
    await billing.subscribe(direct);
    subscription.status = "incomplete_expired";
    invoice.status = "void";
    await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "PAYMENT_REQUIRED" });
    const bindings = await observer.all(app.synza_stripe_subscription);
    invoice.status = "paid";
    subscription.status = "active";
    expect((await billing.handler(event("customer.subscription.updated", subscription))).ok).toBe(
      false,
    );
    subscription.status = "incomplete_expired";
    expect(
      (await billing.handler(event("customer.subscription.updated", subscription, "evt_paid"))).ok,
    ).toBe(false);
    const paid = structuredClone(invoice);
    invoice.status = "void";
    expect((await billing.handler(event("invoice.paid", paid, "evt_conflict"))).ok).toBe(false);
    expect((await billing.handler(event("invoice.paid", { ...paid, id: "in_other" }))).ok).toBe(
      false,
    );
    expect((await billing.handler(event("customer.subscription.deleted", subscription))).ok).toBe(
      false,
    );
    const receipts = await observer.all(app.synza_stripe_webhook_event);
    expect(receipts).toHaveLength(5);
    for (const receipt of receipts)
      expect(receipt).toMatchObject({ status: "failed", processedAt: null });
    expect(await observer.all(app.synza_stripe_subscription)).toEqual(bindings);
    expect(await observer.all(app.synza_stripe_invoice)).toEqual([]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
  } finally {
    await close();
  }
});

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it("rechecks the closed binding before receipt completion", async () => {
  const {
    billing,
    observer: db,
    subscription,
    invoice,
    state,
    event,
    close,
  } = await setupPlanChange();
  try {
    subscription.status = "incomplete";
    invoice.status = "open";
    await billing.subscribe(direct);
    subscription.status = "incomplete_expired";
    invoice.status = "void";
    await expect(billing.subscribe(direct)).rejects.toMatchObject({ code: "PAYMENT_REQUIRED" });
    const [binding] = await db.all(app.synza_stripe_subscription);
    const bind = async (stripeSubscriptionId: string) => {
      const write = await db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_subscription, binding.id, { stripeSubscriptionId }),
      );
      await write.wait();
    };
    state.beforeSubscription = async () => {
      await bind("sub_other");
    };
    const send = () => billing.handler(event("customer.subscription.updated", subscription));
    expect((await send()).ok).toBe(false);
    expect(await db.all(app.synza_stripe_subscription)).toMatchObject([
      { stripeSubscriptionId: "sub_other" },
    ]);
    expect(await db.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", processedAt: null },
    ]);
    state.beforeSubscription = async () => {};
    await bind(subscription.id);
    expect((await send()).status).toBe(204);
    expect(await db.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "processed", attemptCount: 2, lastFailureCode: null },
    ]);
  } finally {
    await close();
  }
});
