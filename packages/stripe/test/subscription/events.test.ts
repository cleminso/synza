import { Effect } from "effect";
import { expect, it } from "vitest";

import { createSynza } from "synza";
import type { BillingEvent } from "synza";

import { app } from "#jazz/bindings/jazz.generated.ts";

import {
  accepted,
  checkout,
  input,
  setupPlanChange,
  simulateReplacement,
  usage,
} from "../api/checkout.ts";

// @lat: [[webhook#customer.updated]]
// @lat: [[webhook#Commercial occurrences]]
it("skips the old snapshot but reports the original replacement after Customer reuse", async () => {
  const { options, pay, event } = checkout();
  const { provider } = options;
  const calls: string[] = [];
  const replacements: BillingEvent[] = [];
  const lifetimes: string[] = [];
  const acceptedRows: { id: string; synzaCustomerId: string | null }[] = [];
  const billing = createSynza({
    ...options,
    storage: { type: "memory" },
    provider: {
      ...provider,
      connect(db, tables, catalog) {
        const operations = provider.connect(db, tables, catalog);
        return {
          ...operations,
          webhook: (request, notify) =>
            operations.webhook(request, (changes) =>
              Effect.gen(function* () {
                const rows = yield* db
                  .all(
                    tables.synza_activity_log
                      .where({ kind: "subscription.replaced" })
                      .select("id", "synzaCustomerId"),
                  )
                  .pipe(Effect.orDie);
                acceptedRows.push(...rows);
                yield* Effect.promise(replaceCustomer);
                yield* notify(changes);
              }),
            ),
        };
      },
    },
    on: {
      "customer.updated": () => {
        calls.push("named");
      },
      "*": ({ event }) => {
        calls.push(event.name);
        if (event.name === "customer.created") lifetimes.push(event.payload.synzaCustomerId);
        if (event.name === "subscription.replaced") replacements.push(event);
      },
    },
  });
  const customer = { id: "org" };
  async function replaceCustomer() {
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    await billing.deleteCustomer(customer);
    await billing.upsertCustomer(customer);
    expect(calls).toEqual([
      "customer.deleted",
      "named",
      "customer.updated",
      "customer.created",
      "subscription.activated",
    ]);
    calls.length = 0;
  }
  try {
    await billing.syncCatalog();
    await billing.upsertCustomer(customer);
    await billing.subscribe(input);
    pay();
    calls.length = 0;
    expect((await billing.handler(event())).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect(calls).toEqual(["subscription.replaced"]);
    expect(acceptedRows).toHaveLength(1);
    expect(lifetimes).toHaveLength(2);
    expect(lifetimes[0]).not.toBe(lifetimes[1]);
    expect(acceptedRows[0].synzaCustomerId).toBe(lifetimes[0]);
    expect(replacements).toMatchObject([
      {
        payload: {
          occurrenceId: acceptedRows[0].id,
          synzaCustomerId: acceptedRows[0].synzaCustomerId,
          customerId: customer.id,
        },
      },
    ]);
  } finally {
    await billing.close();
  }
});

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it.each(["interrupted", "competing recovery", "reused Customer"])(
  "keeps the original Invoice separate from replacement during %s",
  async (path) => {
    const fixture = await setupPlanChange();
    const {
      billing,
      observer: db,
      state,
      session,
      customerUpdates,
      notices,
      invoice,
      subscription,
      pay,
      event,
      calls,
      close,
    } = fixture;
    try {
      await billing.subscribe(input);
      pay();
      session.invoice = null;
      Object.assign(subscription, { latest_invoice: null });
      expect(await billing.subscribe(input)).toEqual(accepted);
      await billing.report(usage);
      const { apply, adjustment } = simulateReplacement(fixture);
      const target = {
        customerId: "org",
        planId: "plus",
        interval: "month",
        intervalCount: 3,
      } as const;
      await billing.subscribe(target);
      apply();
      const [original] = await db.all(app.synza_stripe_subscription);
      const [owner] = await db.all(app.synza_customer.where({ customerId: "org" }));
      expect(await db.all(app.synza_stripe_customer)).toMatchObject([
        {
          id: original.stripeCustomerMappingId,
          synzaCustomerId: owner.id,
          stripeCustomerId: invoice.customer,
        },
      ]);
      const send = () => billing.handler(event("invoice.paid", invoice));
      const receipt = app.synza_stripe_webhook_event.where({ eventType: "invoice.paid" });
      const rows = app.synza_stripe_invoice;
      const snapshot = async () => ({
        grants: await db.all(app.synza_entitlement.orderBy("id")),
        activity: await db.all(app.synza_activity_log.orderBy("id")),
        assignments: await db.all(app.synza_subscription.orderBy("id")),
      });
      let before = await snapshot();
      calls.length = 0;
      if (path === "interrupted") {
        await billing.handler(event("invoice.finalized", { ...invoice, status: "open" }));
        const [{ id: _id, ...copy }] = await db.all(rows);
        const duplicate = await db.serializableTransaction((tx) => tx.insert(rows, copy));
        await duplicate.wait();
        expect((await send()).ok).toBe(false);
        expect(await snapshot()).toEqual(before);
        expect(await db.all(app.synza_stripe_subscription)).toEqual([original]);
        expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
        const repair = await db.serializableTransaction((tx) =>
          tx.delete(rows, duplicate.value.id),
        );
        await repair.wait();
      } else {
        state.beforeSubscription = async () => {
          state.beforeSubscription = async () => {};
          if (path === "reused Customer") {
            await billing.deleteCustomer({ id: "org" });
            await billing.upsertCustomer({ id: "org" });
            // @lat: [[webhook#customer.updated]]
            // Exclude the replacement's own Free defaults.
            customerUpdates.length = notices.length = 0;
          } else expect(await billing.subscribe(target)).toEqual(accepted);
          await billing.report(usage);
          before = await snapshot();
        };
        expect((await send()).ok).toBe(false);
        expect(await snapshot()).toEqual(before);
        expect(await db.all(rows)).toEqual([]);
      }
      expect(await db.all(receipt)).toMatchObject([{ status: "failed", processedAt: null }]);
      if (path === "reused Customer") {
        expect((await send()).ok).toBe(false);
        expect(await db.all(receipt)).toMatchObject([{ status: "failed", attemptCount: 2 }]);
        expect(await snapshot()).toEqual(before);
        expect(await db.all(app.synza_stripe_subscription)).toEqual([]);
        expect(await db.all(rows)).toEqual([]);
        const [replacement] = await db.all(app.synza_customer.where({ customerId: "org" }));
        expect(replacement.id).not.toBe(owner.id);
        expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
        expect(customerUpdates).toEqual([]);
        expect(notices).toEqual([]);
      } else {
        expect((await send()).status).toBe(204);
        expect(await db.all(receipt)).toMatchObject([{ status: "processed", attemptCount: 2 }]);
        expect(await db.all(app.synza_stripe_subscription)).toMatchObject([
          {
            id: original.id,
            stripeCustomerMappingId: original.stripeCustomerMappingId,
            currentAssignmentId: original.replacementSubscriptionId,
            stripeStartInvoiceId: invoice.id,
            stripeReplacementInvoiceId: null,
          },
        ]);
        expect(await db.all(rows)).toMatchObject([
          { synzaCustomerId: owner.id, stripeInvoiceId: invoice.id, status: "paid" },
        ]);
        expect(invoice.id).not.toBe(adjustment.id);
        if (path === "competing recovery") expect(await snapshot()).toEqual(before);
        expect((await billing.check(usage)).balance).toEqual({
          remaining: path === "interrupted" ? 200n : 199n,
        });
      }
      expect(calls.filter((c) => !c.startsWith("GET"))).toEqual(
        path === "reused Customer" ? ["DELETE /v1/customers/cus_org"] : [],
      );
    } finally {
      await close();
    }
  },
);

// @lat: [[webhook#Duplicates, ordering, and retries]]
it.each(["scheduled", "terminated"])(
  "completes delayed Checkout after End is %s",
  async (phase) => {
    const fixture = await setupPlanChange();
    const { billing, observer, item, subscription, pay, event, calls, notices, close } = fixture;
    try {
      item.current_period_end = 2100000000;
      await billing.subscribe(input);
      const session = structuredClone(pay());
      expect(await billing.subscribe(input)).toEqual(accepted);
      await billing.cancel({ customerId: "org", planId: "go" });
      if (phase === "terminated") {
        subscription.status = "canceled";
        expect(
          (await billing.handler(event("customer.subscription.deleted", subscription, "evt_end")))
            .status,
        ).toBe(204);
      }
      await billing.report(usage);
      const before = await fixture.subscriptionState();
      calls.length = notices.length = 0;
      for (const field of ["customer", "client_reference_id", "subscription", "id", "invoice"]) {
        const conflict = { ...session, [field]: "other" };
        const eventId = `evt_wrong_${field}`;
        expect(
          (await billing.handler(event("checkout.session.completed", conflict, eventId))).ok,
        ).toBe(false);
        expect(
          await observer.all(app.synza_stripe_webhook_event.where({ stripeEventId: eventId })),
        ).toMatchObject([{ status: "failed", processedAt: null }]);
      }
      expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
      calls.length = 0;
      const send = () =>
        billing.handler(event("checkout.session.completed", session, "evt_delayed"));
      expect([(await send()).status, (await send()).status]).toEqual([204, 204]);
      expect(
        await observer.all(app.synza_stripe_webhook_event.where({ stripeEventId: "evt_delayed" })),
      ).toMatchObject([{ status: "processed", attemptCount: 1, processedAt: expect.any(Date) }]);
      if (phase === "scheduled") before.bindings[0].observationRevision++;
      expect(await fixture.subscriptionState()).toEqual(before);
      expect((await billing.check(usage)).balance).toEqual({
        remaining: phase === "terminated" ? 9n : 99n,
      });
      expect(notices).toEqual([]);
      expect(calls).toEqual(phase === "scheduled" ? ["GET /v1/subscriptions/sub_one"] : []);
    } finally {
      await close();
    }
  },
);

// @lat: [[stripe#Verification by operation#Invoice evidence]]
it.each(["original", "replacement"])(
  "preserves access loss without accepting a missing %s Invoice relationship",
  async (claim) => {
    const fixture = await setupPlanChange();
    const {
      billing,
      observer: db,
      pay,
      subscription,
      invoice,
      event,
      calls,
      notices,
      close,
    } = fixture;
    const links = app.synza_stripe_subscription;
    try {
      await billing.subscribe(input);
      pay();
      expect(await billing.subscribe(input)).toEqual(accepted);
      await billing.report(usage);
      let snapshot = { ...invoice, parent: undefined };
      if (claim === "replacement") {
        const { adjustment, apply } = simulateReplacement(fixture);
        await billing.subscribe({
          customerId: "org",
          planId: "plus",
          interval: "month",
          intervalCount: 3,
        });
        apply();
        snapshot = { ...adjustment, parent: undefined };
      }
      const [original] = await db.all(links);
      const field = claim === "original" ? "stripeStartInvoiceId" : "stripeReplacementInvoiceId";
      expect(original[field]).toBe(snapshot.id);
      const grants = await db.all(app.synza_entitlement.orderBy("id"));
      calls.length = notices.length = 0;
      subscription.status = "unpaid";
      const send = (object: object, id: string) =>
        billing.handler(event("invoice.paid", object, id));
      expect((await send({ ...snapshot, customer: "cus_other" }, "evt_wrong")).ok).toBe(false);
      const other = await db.serializableTransaction((tx) =>
        tx.insert(links, {
          stripeCustomerMappingId: original.stripeCustomerMappingId,
          paymentRoute: "direct",
          [claim === "original" ? "stripeReplacementInvoiceId" : "stripeStartInvoiceId"]:
            snapshot.id,
        }),
      );
      await other.wait();
      expect((await send(snapshot, "evt_shared")).ok).toBe(false);
      const repair = await db.serializableTransaction((tx) => tx.delete(links, other.value.id));
      await repair.wait();
      expect(calls).toEqual([]);
      expect((await billing.check(usage)).allowed).toBe(true);
      const missing =
        claim === "original" ? snapshot : { ...snapshot, parent: null, billing_reason: "manual" };
      expect((await send(missing, "evt_missing")).ok).toBe(false);
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
      subscription.status = "active";
      expect((await send(missing, "evt_missing")).ok).toBe(false);
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(await db.all(links)).toMatchObject([
        {
          status: "unpaid",
          stripeStartInvoiceId: invoice.id,
          stripeReplacementInvoiceId: original.stripeReplacementInvoiceId,
          replacementSubscriptionId: original.replacementSubscriptionId,
        },
      ]);
      expect(await db.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
      expect(await db.all(app.synza_stripe_invoice)).toEqual([]);
      expect(
        await db.all(app.synza_stripe_webhook_event.where({ stripeEventId: "evt_missing" })),
      ).toMatchObject([{ status: "failed", attemptCount: 2, lastFailureCode: "ATTRIBUTION" }]);
      expect(notices).toEqual(["customer.updated"]);
    } finally {
      await close();
    }
  },
);

// @lat: [[stripe#Verification by operation#Invoice evidence]]
it.each([
  ["subscription_create", "both roles on one binding"],
  ["subscription_create", "stripeStartInvoiceId"],
  ["subscription_create", "stripeReplacementInvoiceId"],
  ["subscription_cycle", "stripeStartInvoiceId"],
  ["subscription_cycle", "stripeReplacementInvoiceId"],
  ["subscription_update", "stripeStartInvoiceId"],
  ["subscription_update", "stripeReplacementInvoiceId"],
] as const)(
  "rejects a %s Invoice with a competing claim through %s during verification",
  async (reason, field) => {
    const fixture = await setupPlanChange();
    const {
      billing,
      observer: db,
      pay,
      state,
      subscription,
      invoice,
      event,
      calls,
      notices,
      close,
    } = fixture;
    const links = app.synza_stripe_subscription;
    try {
      await billing.subscribe(input);
      pay();
      expect(await billing.subscribe(input)).toEqual(accepted);
      expect(await billing.report(usage)).toEqual({ success: true, consumed: 1n });
      const grants = await db.all(app.synza_entitlement.orderBy("id"));
      const activity = await db.all(app.synza_activity_log.orderBy("id"));
      const snapshot = {
        ...invoice,
        id: reason === "subscription_create" ? invoice.id : "in_other",
        billing_reason: reason,
      };
      const send = () => billing.handler(event("invoice.paid", snapshot, "evt_conflict"));
      // @lat: [[webhook#customer.updated]]
      const { customerUpdates } = fixture;
      customerUpdates.length = 0;
      const update = (billingStatus: string) => ({
        customerId: "org",
        subscriptions: [{ planId: "go", phase: "assigned", billingStatus }],
      });
      const receipt = app.synza_stripe_webhook_event.where({ stripeEventId: "evt_conflict" });
      subscription.status = "unpaid";
      calls.length = notices.length = 0;
      let repair: (() => Promise<void>) | undefined;
      state.beforeSubscription = async () => {
        repair = await fixture.claimInvoice(field, snapshot.id);
      };
      expect((await send()).ok).toBe(false);
      expect(await db.all(receipt)).toMatchObject([
        { status: "failed", lastFailureCode: "ATTRIBUTION", attemptCount: 1, processedAt: null },
      ]);
      expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
      expect(notices).toEqual(["customer.updated"]);
      expect(customerUpdates).toMatchObject([update("unpaid")]);
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(await db.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
      const restricted = await db.all(app.synza_activity_log.orderBy("id"));
      expect(restricted).toEqual(expect.arrayContaining(activity));
      expect(
        restricted.filter((row) => !activity.some((prior) => prior.id === row.id)),
      ).toMatchObject([
        { kind: "subscription.eligibility_changed", details: { eligibility: "ineligible" } },
      ]);
      state.beforeSubscription = async () => {};
      subscription.status = "active";
      expect((await send()).ok).toBe(false);
      expect((await billing.check(usage)).allowed).toBe(false);
      expect(await db.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
      expect(await db.all(app.synza_activity_log.orderBy("id"))).toEqual(restricted);
      expect(await db.all(app.synza_stripe_invoice)).toEqual([]);
      expect(notices).toEqual(["customer.updated"]);
      const same = field === "both roles on one binding";
      const stripeSubscriptionId = same ? subscription.id : "sub_other";
      const [other] = await db.all(links.where({ stripeSubscriptionId }));
      expect(other[same ? "stripeReplacementInvoiceId" : field]).toBe(snapshot.id);
      if (!repair) throw new Error("Expected a competing Invoice claim");
      await repair();
      expect((await send()).status).toBe(204);
      expect(await db.all(receipt)).toMatchObject([{ status: "processed", attemptCount: 3 }]);
      expect(customerUpdates).toMatchObject([update("unpaid"), update("active")]);
      const restored = await billing.check(usage);
      expect(restored.allowed).toBe(true);
      expect(restored.balance).toEqual({ remaining: 99n });
      expect(await db.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
      expect(await db.all(app.synza_stripe_invoice)).toMatchObject([
        { stripeInvoiceId: snapshot.id },
      ]);
    } finally {
      await close();
    }
  },
);

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
it("checks current eligibility for distinct settled Checkout deliveries and skips replay", async () => {
  const { billing, observer, pay, subscription, event, calls, close } = await setupPlanChange();
  try {
    await billing.subscribe(input);
    const session = structuredClone(pay());
    expect(await billing.subscribe(input)).toEqual(accepted);
    await billing.report(usage);
    const grants = await observer.all(app.synza_entitlement.orderBy("id"));
    const send = (type: string) => billing.handler(event(type, session));
    calls.length = 0;
    subscription.status = "unpaid";
    expect((await send("checkout.session.completed")).status).toBe(204);
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
    expect((await billing.check(usage)).allowed).toBe(false);
    subscription.status = "active";
    calls.length = 0;
    expect((await send("checkout.session.completed")).status).toBe(204);
    expect(calls).toEqual([]);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect((await send("checkout.session.async_payment_succeeded")).status).toBe(204);
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(await observer.all(app.synza_entitlement.orderBy("id"))).toEqual(grants);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("records the creation Invoice after replacement and termination only with receipt completion", async () => {
  const fixture = await setupPlanChange();
  const {
    billing,
    observer: db,
    pay,
    session,
    subscription,
    invoice,
    event,
    calls,
    notices,
    close,
  } = fixture;
  try {
    await billing.subscribe(input);
    pay();
    session.invoice = null;
    Object.assign(subscription, { latest_invoice: null });
    expect(await billing.subscribe(input)).toEqual(accepted);
    const { apply } = simulateReplacement(fixture);
    const target = {
      customerId: "org",
      planId: "plus",
      interval: "month",
      intervalCount: 3,
    } as const;
    await billing.subscribe(target);
    apply();
    expect(await billing.subscribe(target)).toEqual(accepted);
    subscription.status = "canceled";
    expect(
      (await billing.handler(event("customer.subscription.deleted", subscription))).status,
    ).toBe(204);
    await billing.report(usage);
    const snapshot = async () => ({
      assignments: await db.all(app.synza_subscription.orderBy("id")),
      grants: await db.all(app.synza_entitlement.orderBy("id")),
      activity: await db.all(app.synza_activity_log.orderBy("id")),
    });
    const before = await snapshot();
    const links = app.synza_stripe_subscription;
    const [original] = await db.all(links);
    expect(original.id).toBe(session.client_reference_id);
    expect(original.currentAssignmentId).not.toBe(original.id);
    expect(original.stripeStartInvoiceId).toBeNull();
    const send = () => billing.handler(event("invoice.paid", invoice));
    const receipt = app.synza_stripe_webhook_event.where({ eventType: "invoice.paid" });
    // @lat: [[webhookProcessing#Receipt and effect acceptance]]
    const rows = app.synza_stripe_invoice;
    await billing.handler(event("invoice.finalized", { ...invoice, status: "open" }));
    const [{ id: _id, ...copy }] = await db.all(rows);
    const duplicate = await db.serializableTransaction((tx) => tx.insert(rows, copy));
    await duplicate.wait();
    calls.length = notices.length = 0;
    expect((await send()).ok).toBe(false);
    expect(await db.all(receipt)).toMatchObject([{ status: "failed", processedAt: null }]);
    expect(await db.all(links)).toEqual([original]);
    const repair = await db.serializableTransaction((tx) => tx.delete(rows, duplicate.value.id));
    await repair.wait();
    expect([(await send()).status, (await send()).status]).toEqual([204, 204]);
    expect(await db.all(receipt)).toMatchObject([{ status: "processed", attemptCount: 2 }]);
    expect(await db.all(links)).toEqual([{ ...original, stripeStartInvoiceId: invoice.id }]);
    expect(await snapshot()).toEqual(before);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 9n });
    expect(notices).toEqual(["invoice.updated"]);
    expect(calls).toEqual([]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("checks ownership and excludes other Invoice claims before linking a late Checkout", async () => {
  const {
    billing,
    observer: db,
    pay,
    session,
    subscription,
    invoice,
    event,
    close,
  } = await setupPlanChange();
  const links = app.synza_stripe_subscription;
  try {
    await billing.subscribe(input);
    const settled = structuredClone(pay());
    session.invoice = null;
    Object.assign(subscription, { latest_invoice: null });
    expect(await billing.subscribe(input)).toEqual(accepted);
    subscription.status = "canceled";
    expect(
      (await billing.handler(event("customer.subscription.deleted", subscription))).status,
    ).toBe(204);
    const [original] = await db.all(links);
    const send = () => billing.handler(event("checkout.session.completed", settled));
    for (const field of ["stripeStartInvoiceId", "stripeReplacementInvoiceId"] as const) {
      const other = await db.serializableTransaction((tx) =>
        tx.insert(links, {
          stripeCustomerMappingId: original.stripeCustomerMappingId,
          paymentRoute: "direct",
          [field]: invoice.id,
        }),
      );
      await other.wait();
      expect((await send()).ok).toBe(false);
      expect((await billing.handler(event("invoice.paid", invoice))).ok).toBe(false);
      const repair = await db.serializableTransaction((tx) => tx.delete(links, other.value.id));
      await repair.wait();
      expect(await db.all(links)).toEqual([original]);
    }
    const wrong = structuredClone(invoice);
    wrong.parent.subscription_details.metadata.synza_subscription_id = "another";
    expect((await billing.handler(event("invoice.paid", wrong, "evt_wrong_start"))).ok).toBe(false);
    const foreign = { ...invoice, customer: "another" };
    expect((await billing.handler(event("invoice.paid", foreign, "evt_foreign"))).ok).toBe(false);
    expect(await db.all(links)).toEqual([original]);
    expect((await send()).status).toBe(204);
    expect(await db.all(links)).toEqual([{ ...original, stripeStartInvoiceId: invoice.id }]);
  } finally {
    await close();
  }
});

// @lat: [[webhook#Supported events]]
it("accepts a renewal period update after Start activation", async () => {
  const { billing, observer, subscription, item, event, close } = await setupPlanChange();
  try {
    expect(await billing.subscribe({ ...input, forceCheckout: false })).toEqual(accepted);
    item.current_period_start = 200;
    item.current_period_end = 300;
    expect(
      (await billing.handler(event("customer.subscription.updated", subscription))).status,
    ).toBe(204);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { currentPeriodEnd: new Date(300000) },
    ]);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "processed" },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
it("retries Checkout as lifecycle work if a command activates during verification", async () => {
  const { billing, state, pay, subscription, event, close } = await setupPlanChange();
  try {
    await billing.subscribe(input);
    const session = pay();
    state.beforeSubscription = async () => {
      state.beforeSubscription = async () => {};
      expect(await billing.subscribe(input)).toEqual(accepted);
      subscription.status = "paused";
    };
    const send = () => billing.handler(event("checkout.session.completed", session));
    expect((await send()).ok).toBe(false);
    expect((await billing.check(usage)).allowed).toBe(true);
    expect((await send()).status).toBe(204);
    expect((await billing.check(usage)).allowed).toBe(false);
  } finally {
    await close();
  }
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
it("keeps an update retryable if a command activates during the Stripe read", async () => {
  const { billing, observer, state, subscription, invoice, item, event, close } =
    await setupPlanChange();
  try {
    const direct = { ...input, forceCheckout: false };
    subscription.status = "incomplete";
    invoice.status = "open";
    expect((await billing.subscribe(direct)).status).toBe("interaction_required");
    subscription.status = "active";
    invoice.status = "paid";
    item.current_period_start = 200;
    item.current_period_end = 300;
    let command;
    state.beforeSubscription = async () => {
      state.beforeSubscription = async () => {};
      command = await billing.subscribe(direct);
      await billing.report(usage);
    };
    const response = await billing.handler(event("customer.subscription.updated", subscription));
    expect(command).toEqual(accepted);
    expect(response.status).toBe(500);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", processedAt: null },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await close();
  }
});

// @lat: [[webhook#Duplicates, ordering, and retries]]
it.each([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.resumed",
])("activates Checkout once from %s and skips reads on replay", async (type) => {
  const { billing, observer, pay, subscription, event, calls, notices, close } =
    await setupPlanChange();
  try {
    await billing.subscribe(input);
    notices.length = 0;
    const session = pay();
    const send = () =>
      billing.handler(event(type, type.startsWith("checkout.") ? session : subscription));
    expect((await send()).status).toBe(204);
    if (type.startsWith("checkout."))
      expect(calls).not.toContain(`GET /v1/checkout/sessions/${session.id}`);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    await billing.report(usage);
    const before = [...calls];
    expect((await send()).status).toBe(204);
    expect(calls).toEqual(before);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(notices).toEqual(["customer.updated"]);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "processed", attemptCount: 1, eventType: type },
    ]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("attributes a missing Checkout Invoice link by the retained Subscription", async () => {
  const { billing, observer, pay, session, subscription, invoice, event, close } =
    await setupPlanChange();
  try {
    await billing.subscribe(input);
    pay();
    session.invoice = null;
    Object.assign(subscription, { latest_invoice: null });
    await billing.subscribe(input);
    const links = () => observer.all(app.synza_stripe_subscription);
    expect(await links()).toMatchObject([{ stripeStartInvoiceId: null }]);
    const snapshot = structuredClone(invoice);
    Object.assign(snapshot.parent.subscription_details, { metadata: {} });
    expect((await billing.handler(event("invoice.paid", snapshot))).status).toBe(204);
    expect(await links()).toMatchObject([{ stripeStartInvoiceId: invoice.id }]);
    expect(
      await observer.all(app.synza_activity_log.where({ kind: "subscription.replaced" })),
    ).toHaveLength(1);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Verification by operation]]
it("settles a Direct Start and observes a distinct renewal Invoice", async () => {
  const { billing, observer, invoice, subscription, event, notices, close } =
    await setupPlanChange();
  try {
    invoice.status = "open";
    subscription.status = "incomplete";
    await billing.subscribe({ ...input, forceCheckout: false });
    notices.length = 0;
    expect((await billing.handler(event("invoice.payment_action_required", invoice))).status).toBe(
      204,
    );
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect(notices).toEqual(["invoice.updated"]);
    invoice.status = "paid";
    subscription.status = "active";
    expect((await billing.handler(event("invoice.paid", invoice))).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    const renewal = { ...invoice, id: "in_renewal", billing_reason: "subscription_cycle" };
    expect((await billing.handler(event("invoice.paid", renewal, "evt_renewal"))).status).toBe(204);
    expect(
      await observer.all(app.synza_stripe_webhook_event.where({ stripeEventId: "evt_renewal" })),
    ).toMatchObject([{ status: "processed" }]);
    expect(await observer.all(app.synza_stripe_invoice.orderBy("stripeInvoiceId"))).toMatchObject([
      { stripeInvoiceId: invoice.id, status: "paid" },
      { stripeInvoiceId: renewal.id, status: "paid" },
    ]);
    expect(notices).toEqual([
      "invoice.updated",
      "customer.updated",
      "invoice.updated",
      "invoice.updated",
    ]);
  } finally {
    await close();
  }
});

// @lat: [[stripe#Remote execution and local acceptance]]
it.each(["eligible", "restricted"])(
  "preserves Checkout activation before the open Session response returns: %s",
  async (eligibility) => {
    const { billing, observer, state, pay, event, subscription, notices, events, close } =
      await setupPlanChange();
    try {
      events.length = notices.length = 0;
      let status: number | undefined;
      const grants = () => observer.all(app.synza_entitlement.orderBy("id"));
      let consumed: Awaited<ReturnType<typeof grants>> | undefined;
      state.beforeReturn = async () => {
        pay();
        status = (await billing.handler(event())).status;
        expect(await billing.report(usage)).toEqual({ success: true, consumed: 1n });
        consumed = await grants();
        if (eligibility === "restricted") {
          subscription.status = "unpaid";
          expect(
            (await billing.handler(event("customer.subscription.updated", subscription))).status,
          ).toBe(204);
        }
      };
      expect(await billing.subscribe(input)).toEqual(accepted);
      expect(status).toBe(204);
      // @lat: [[webhookProcessing#Concurrency and ordering]]
      expect(await grants()).toEqual(consumed);
      if (eligibility === "restricted") {
        expect((await billing.check(usage)).allowed).toBe(false);
        expect(await observer.all(app.synza_stripe_subscription)).toMatchObject([
          { status: "unpaid" },
        ]);
      } else expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      expect(
        await observer.all(app.synza_activity_log.where({ kind: "subscription.replaced" })),
      ).toHaveLength(1);
      expect(notices).toEqual(
        eligibility === "restricted"
          ? ["customer.updated", "customer.updated"]
          : ["customer.updated"],
      );
      expect(events.filter((event) => event.name === "subscription.replaced")).toHaveLength(1);
    } finally {
      await close();
    }
  },
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it("rolls back activation on conflicting Invoice rows and accepts both changes on retry", async () => {
  const {
    billing,
    observer: db,
    invoice,
    pay,
    event,
    notices,
    events,
    close,
  } = await setupPlanChange();
  const rows = app.synza_stripe_invoice;
  try {
    await billing.subscribe(input);
    pay();
    expect(
      (await billing.handler(event("invoice.finalized", { ...invoice, status: "open" }))).status,
    ).toBe(204);
    const [{ id: original, ...copy }] = await db.all(rows);
    const duplicate = await db.serializableTransaction((tx) => tx.insert(rows, copy));
    await duplicate.wait();
    events.length = notices.length = 0;
    const send = () => billing.handler(event("invoice.paid", invoice));
    const receipt = app.synza_stripe_webhook_event.where({ eventType: "invoice.paid" });
    expect((await send()).ok).toBe(false);
    expect(await db.all(receipt)).toMatchObject([
      { status: "failed", attemptCount: 1, lastFailureCode: "ATTRIBUTION" },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
    expect(notices).toEqual([]);
    expect(events).toEqual([]);
    const repair = await db.serializableTransaction((tx) => tx.delete(rows, duplicate.value.id));
    await repair.wait();
    expect((await send()).status).toBe(204);
    expect((await send()).status).toBe(204);
    expect(await db.all(receipt)).toMatchObject([{ status: "processed", attemptCount: 2 }]);
    expect(await db.all(rows)).toMatchObject([{ id: original, status: "paid" }]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 100n });
    expect(events.map((event) => event.name)).toEqual([
      "customer.updated",
      "invoice.updated",
      "subscription.replaced",
    ]);
  } finally {
    await close();
  }
});

// @lat: [[webhookProcessing#Failure and continuation]]
it("distinguishes a provider read failure during Start recovery from invalid evidence", async () => {
  const { billing, observer, invoice, subscription, state, event, close } = await setupPlanChange();
  try {
    invoice.status = "open";
    subscription.status = "incomplete";
    await billing.subscribe({ ...input, forceCheckout: false });
    state.failSubscription = true;
    const send = () => billing.handler(event("customer.subscription.updated", subscription));
    expect((await send()).ok).toBe(false);
    expect(await observer.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", lastFailureCode: "PROVIDER_READ" },
    ]);
    state.failSubscription = false;
    expect((await send()).status).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 10n });
  } finally {
    await close();
  }
});
