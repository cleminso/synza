import { expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import { createSynza } from "synza";
import { createSynza as scoped } from "synza/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { retainCatalog } from "../../../synza/src/catalog/retention.ts";
import { prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { report, check } from "../../../synza/src/entitlement/usage.ts";
import { executeSubscribe } from "../../../synza/src/subscription/operations.ts";
import { saveCustomer } from "../../../synza/test/customer/save.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";
import { checkout, input, usage, accepted, origin, go } from "./fixture.ts";
const direct = { customerId: "org", planId: "go", intervalCount: 3 } as const;

// @lat: [[subscription#Renewal and payment failure]]
it("renews the existing assignment without replaying Start", async () => {
  const { options, subscription, item, calls, event, pay, invoice } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const notices: string[] = [];
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
    on: {
      "*": ({ event }) => {
        notices.push(event.name);
      },
    },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(input);
    pay();
    expect((await billing.handler(event())).status).toBe(204);
    await billing.report(usage);
    const before = await jazz.db.all(app.synza_entitlement);
    const assignments = await jazz.db.all(app.synza_subscription);
    notices.length = calls.length = 0;
    item.current_period_start = 200;
    item.current_period_end = 300;
    const renewal = {
      ...invoice,
      id: "in_cycle",
      billing_reason: "subscription_cycle",
      status: "open",
    };
    const deliver = () => billing.handler(event("invoice.payment_failed", renewal));
    expect((await deliver()).status).toBe(204);
    expect((await deliver()).status).toBe(204);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      {
        currentPeriodStart: new Date(200000),
        currentPeriodEnd: new Date(300000),
        billingStatus: "active",
      },
    ]);
    expect(await jazz.db.all(app.synza_subscription)).toEqual(assignments);
    expect(await jazz.db.all(app.synza_entitlement)).toEqual(before);
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      {
        stripeInvoiceId: "in_one",
        stripeCheckoutSessionId: "cs_one",
        currentAssignmentId: subscription.metadata.synza_subscription_id,
      },
    ]);
    expect(notices).toEqual(["invoice.updated"]);
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[subscription#Renewal and payment failure]]
it("applies current ineligibility when Checkout completion arrives after activation", async () => {
  const { options, subscription, pay, calls, event } = checkout();
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(input);
    pay();
    const delayed = event();
    expect(await billing.subscribe(input)).toEqual(accepted);
    await billing.report(usage);
    subscription.status = "unpaid";
    calls.length = 0;
    expect((await billing.handler(delayed.clone())).status).toBe(204);
    expect((await billing.handler(delayed)).status).toBe(204);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one"]);
    subscription.status = "active";
    expect(
      (await billing.handler(event("customer.subscription.updated", subscription))).status,
    ).toBe(204);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
  } finally {
    await billing.close();
  }
});

// @lat: [[stripe#Operation identity and correlation]]
it("binds a late Checkout creation Invoice once without replaying activation", async () => {
  const { options, session, invoice, pay, calls, event } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(input);
    pay();
    session.invoice = null;
    expect(await billing.subscribe(input)).toEqual(accepted);
    await billing.report(usage);
    const assignments = await jazz.db.all(app.synza_subscription);
    const entitlements = await jazz.db.all(app.synza_entitlement);
    const assignment = assignments.find((row) => row.id === session.client_reference_id);
    expect.assert(assignment);
    calls.length = 0;
    const deliver = (id: string) =>
      billing.handler(event("invoice.paid", { ...invoice, id }, `evt_${id}`));
    expect((await deliver(invoice.id)).status).toBe(204);
    expect((await deliver(invoice.id)).status).toBe(204);
    expect((await deliver("in_conflict")).status).toBeGreaterThanOrEqual(500);
    expect(await jazz.db.all(app.synza_subscription)).toEqual(assignments);
    expect(await jazz.db.all(app.synza_entitlement)).toEqual(entitlements);
    expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
      {
        id: assignment.id,
        currentAssignmentId: assignment.id,
        stripeInvoiceId: invoice.id,
        stripeCheckoutSessionId: session.id,
      },
    ]);
    expect(await jazz.db.all(app.synza_stripe_invoice)).toMatchObject([
      { stripeInvoiceId: invoice.id, customerId: assignment.customerId },
    ]);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one", "GET /v1/subscriptions/sub_one"]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
it("preserves both eligibility states through past_due and restores without collecting again", async () => {
  const { options, subscription, invoice, calls, event } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(direct);
    await billing.report(usage);
    const before = await jazz.db.all(app.synza_entitlement);
    calls.length = 0;
    Object.assign(subscription, {
      latest_invoice: {
        ...invoice,
        id: "in_cycle",
        billing_reason: "subscription_cycle",
        status: "open",
      },
    });
    for (const [id, status, allowed] of [
      ["first", "past_due", true],
      ["stop", "unpaid", false],
      ["retry", "past_due", false],
      ["restore", "active", true],
    ] as const) {
      subscription.status = status;
      expect(
        (await billing.handler(event("customer.subscription.updated", subscription, `evt_${id}`)))
          .status,
      ).toBe(204);
      expect((await billing.check(usage)).allowed).toBe(allowed);
      expect((await billing.getCustomer({ id: "org" }))?.subscriptions[0].billingStatus).toBe(
        status,
      );
    }
    expect(await jazz.db.all(app.synza_entitlement)).toEqual(before);
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    expect(
      await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.eligibility_changed" })),
    ).toHaveLength(2);
    expect(calls).toEqual(Array(4).fill("GET /v1/subscriptions/sub_one"));
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[subscription#Renewal and payment failure]]
it("preserves eligibility on failed verification and accepts restriction with a changed cutoff", async () => {
  const { options, subscription, item, state, event } = checkout();
  const billing = createSynza({ ...options, storage: { type: "memory" } });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(direct);
    subscription.status = "unpaid";
    item.current_period_start = 200;
    item.current_period_end = 300;
    const deliver = () => billing.handler(event("customer.subscription.updated", subscription));
    state.failSubscription = true;
    expect((await deliver()).status).toBe(503);
    expect((await billing.check(usage)).allowed).toBe(true);
    state.failSubscription = false;
    subscription.cancel_at = 300;
    expect((await deliver()).status).toBe(204);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect((await billing.getCustomer({ id: "org" }))?.subscriptions[0]).toMatchObject({
      billingStatus: "unpaid",
      currentPeriodEnd: new Date(300000),
      cancellationScheduledFor: new Date(300000),
    });
    subscription.cancel_at = null;
    expect(
      (await billing.handler(event("customer.subscription.updated", subscription, "evt_clear")))
        .status,
    ).toBe(204);
    expect((await billing.check(usage)).allowed).toBe(false);
  } finally {
    await billing.close();
  }
});

// @lat: [[webhookProcessing#Concurrency and ordering]]
it("does not clear missing cutoff evidence or let a stale clearance undo a newer End", async () => {
  const { options, subscription, event, state, item } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(direct);
    const send = async (id: string) =>
      (await billing.handler(event("customer.subscription.updated", subscription, id))).status;
    subscription.status = "past_due";
    subscription.cancel_at_period_end = true;
    subscription.items = { object: "list", data: [{ ...item, id: "si_other" }], has_more: true };
    state.moreItems = [item];
    expect(await send("evt_bound")).toBe(204);
    state.moreItems = [];
    expect(await send("evt_missing")).toBe(503);
    expect(
      (await billing.getCustomer({ id: "org" }))?.subscriptions[0].cancellationScheduledFor,
    ).toEqual(new Date(200000));
    subscription.cancel_at_period_end = false;
    state.beforeSubscription = async () => {
      state.beforeSubscription = async () => {};
      subscription.cancel_at = 4000000000;
      expect(await send("evt_newer")).toBe(204);
    };
    expect(await send("evt_stale")).toBe(503);
    expect(
      (await billing.getCustomer({ id: "org" }))?.subscriptions[0].cancellationScheduledFor,
    ).toEqual(new Date(4000000000000));
    expect(await send("evt_same")).toBe(204);
    expect(
      await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.end_scheduled" })),
    ).toHaveLength(2);
    expect(
      await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.intent_cleared" })),
    ).toHaveLength(0);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[subscription#Resume]]
it.effect.each(["before", "after", "unverified"] as const)(
  "clears End %s without implicit restoration",
  (scenario) =>
    Effect.gen(function* () {
      const { options, subscription, event, item } = checkout();
      const notices: (Date | null)[] = [];
      const jazz = yield* Effect.acquireRelease(
        Effect.sync(() => createJazz({ app, permissions, store: memory() })),
        (host) => Effect.promise(() => host.close()),
      );
      const db = Jazz.fromDb(jazz.db);
      const billing = yield* scoped({
        ...options,
        storage: { type: "host", load: () => ({ jazz, app }) },
        on: {
          "customer.updated": ({ payload }) => {
            notices.push(payload.subscriptions[0].cancellationScheduledFor);
          },
        },
      });
      yield* billing.publishCatalog({ approve: () => true });
      yield* billing.upsertCustomer({ id: "org" });
      yield* billing.subscribe(direct);
      yield* billing.report(usage);
      const paid = app.synza_entitlement.where({
        subscriptionId: subscription.metadata.synza_subscription_id,
      });
      const grants = yield* db.all(paid);
      expect(grants).toMatchObject([{ balance: 99n }]);
      notices.length = 0;
      const deliver = (id: string) =>
        billing.handler(event("customer.subscription.updated", subscription, id));
      subscription.cancel_at_period_end = true;
      expect((yield* deliver("evt_end")).status).toBe(204);
      expect((yield* deliver("evt_again")).status).toBe(204);
      expect((yield* billing.check(usage)).balance).toEqual({ remaining: 99n });
      expect(notices).toEqual([new Date(200000)]);
      if (scenario !== "before") {
        yield* TestClock.adjust("200 seconds");
        expect((yield* billing.check(usage)).allowed).toBe(false);
        expect((yield* billing.getCustomer({ id: "org" }))?.subscriptions[0].planId).toBe("go");
      }
      subscription.cancel_at_period_end = false;
      if (scenario === "unverified") item.price.id = "price_wrong";
      else subscription.status = "past_due";
      expect((yield* deliver("evt_clear")).status).toBe(scenario === "unverified" ? 503 : 204);
      expect(notices).toEqual([new Date(200000), null]);
      expect((yield* billing.check(usage)).allowed).toBe(scenario === "before");
      subscription.status = "active";
      item.price.id = "price_go";
      expect((yield* deliver("evt_active")).status).toBe(204);
      expect((yield* billing.check(usage)).balance).toEqual({ remaining: 99n });
      expect(yield* db.all(paid)).toEqual(grants);
    }),
);

// @lat: [[stripe#Verification by operation#Lifecycle changes]]
it("restores only verified assigned terms, even across pages and overlapping confirmations", async () => {
  const { options, subscription, item, event, state, calls, invoice } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const notices: string[] = [];
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
    on: {
      "customer.updated": () => {
        throw Error("host");
      },
      "*": ({ event }) => {
        notices.push(event.name);
      },
    },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(direct);
    await billing.report(usage);
    const before = await jazz.db.all(app.synza_entitlement);
    notices.length = 0;
    const send = async (id: string) =>
      (await billing.handler(event("customer.subscription.updated", subscription, id))).status;
    subscription.status = "unpaid";
    expect(await send("evt_restrict")).toBe(204);
    expect((await billing.check(usage)).allowed).toBe(false);
    subscription.status = "active";
    for (const mismatch of [
      { id: "si_wrong" },
      { price: { id: "price_wrong" } },
      { quantity: 2 },
    ]) {
      subscription.items.data = [{ ...item, ...mismatch }];
      expect(await send("evt_restore")).toBeGreaterThanOrEqual(500);
      expect((await billing.check(usage)).allowed).toBe(false);
    }
    subscription.items.data = [item];
    subscription.currency = "eur";
    expect(await send("evt_restore")).toBeGreaterThanOrEqual(500);
    subscription.currency = "usd";
    // @lat: [[webhookProcessing#Concurrency and ordering]]
    state.beforeSubscription = async () => {
      state.beforeSubscription = async () => {};
      subscription.status = "past_due";
      expect(await send("evt_confirm")).toBe(204);
    };
    expect(await send("evt_restore")).toBeGreaterThanOrEqual(500);
    expect((await billing.check(usage)).allowed).toBe(false);
    subscription.status = "trialing";
    subscription.items = { object: "list", data: [{ ...item, id: "si_other" }], has_more: true };
    state.moreItems = [item];
    calls.length = 0;
    const cycle = { ...invoice, id: "in_renewal", billing_reason: "subscription_cycle" };
    expect((await billing.handler(event("invoice.paid", cycle))).status).toBe(204);
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one", "GET /v1/subscription_items"]);
    expect(Object.fromEntries(state.itemPage)).toMatchObject({
      subscription: "sub_one",
      starting_after: "si_other",
    });
    expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
    subscription.status = "active";
    expect(await send("evt_restore")).toBe(204);
    expect(await jazz.db.all(app.synza_entitlement)).toEqual(before);
    expect(
      await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.eligibility_changed" })),
    ).toHaveLength(2);
    expect(notices).toEqual(["customer.updated", "customer.updated", "invoice.updated"]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[entitlement#Reset recurring allowances]]
it.effect("restores only the current allowance after missed resets", () =>
  Effect.gen(function* () {
    const { options, subscription, event } = checkout();
    const billing = yield* scoped({ ...options, storage: { type: "memory" } });
    yield* billing.publishCatalog({ approve: () => true });
    yield* billing.upsertCustomer({ id: "org" });
    yield* billing.subscribe(direct);
    yield* billing.report(usage);
    subscription.status = "paused";
    expect(
      (yield* billing.handler(event("customer.subscription.paused", subscription))).status,
    ).toBe(204);
    yield* TestClock.adjust("70 days");
    expect((yield* billing.check(usage)).allowed).toBe(false);
    subscription.status = "active";
    expect(
      (yield* billing.handler(event("customer.subscription.resumed", subscription))).status,
    ).toBe(204);
    expect((yield* billing.check(usage)).balance).toEqual({ remaining: 100n });
    yield* billing.report(usage);
    expect((yield* billing.check(usage)).balance).toEqual({ remaining: 99n });
    // The activation anchor is January 1 UTC, not the restoration date.
    yield* TestClock.adjust("19 days");
    expect((yield* billing.check(usage)).balance).toEqual({ remaining: 99n });
    yield* TestClock.adjust("1 day");
    expect((yield* billing.check(usage)).balance).toEqual({ remaining: 100n });
  }),
);

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
it("restricts paused access despite unresolved payment and unavailable terms", async () => {
  const { options, subscription, event, invoice, calls } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const notices: string[] = [];
  const billing = createSynza({
    ...options,
    storage: { type: "host", load: () => ({ jazz, app }) },
    on: {
      "*": ({ event }) => {
        notices.push(event.name);
      },
    },
  });
  try {
    await billing.publishCatalog({ approve: () => true });
    await billing.upsertCustomer({ id: "org" });
    await billing.subscribe(direct);
    await billing.report(usage);
    const before = await jazz.db.all(app.synza_entitlement);
    const selection = subscription.metadata.synza_subscription_id;
    notices.length = calls.length = 0;
    Object.assign(subscription, {
      status: "paused",
      metadata: {},
      items: null,
      pending_update: { metadata: {} },
    });
    const outstanding = { ...invoice, id: "in_unknown", billing_reason: "subscription_update" };
    const deliver = () => billing.handler(event("invoice.paid", outstanding));
    expect((await deliver()).status).toBeGreaterThanOrEqual(500);
    expect((await billing.check(usage)).allowed).toBe(false);
    expect((await billing.report(usage)).success).toBe(false);
    expect((await deliver()).status).toBeGreaterThanOrEqual(500);
    expect(await jazz.db.all(app.synza_stripe_webhook_event)).toMatchObject([
      { status: "failed", attemptCount: 2 },
    ]);
    expect(
      await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.eligibility_changed" })),
    ).toMatchObject([
      {
        subscriptionId: selection,
        details: { previousEligibility: "eligible", eligibility: "ineligible" },
      },
    ]);
    expect(await jazz.db.all(app.synza_entitlement)).toEqual(before);
    expect(notices).toEqual(["customer.updated"]);
    expect(calls).toEqual(["GET /v1/subscriptions/sub_one", "GET /v1/subscriptions/sub_one"]);
  } finally {
    await billing.close();
    await jazz.close();
  }
});

// @lat: [[allowance#Reset and lifecycle ordering]]
it.effect("rechecks a competing Report at restriction and preserves accepted usage", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const { options, subscription, event } = checkout();
    const catalog = prepareCatalog([go], "usd");
    yield* retainCatalog(left, app, catalog);
    const customer = yield* saveCustomer(left, app, { id: "org" });
    yield* left.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const [version] = yield* tx.all(app.synza_plan_version);
        yield* tx.insert(app.synza_stripe_customer, {
          customerId: customer.id,
          stripeCustomerId: "cus_org",
        });
        yield* tx.insert(app.synza_stripe_plan, {
          planVersionId: version.id,
          billingInterval: "month",
          billingIntervalCount: 3,
          stripeProductId: "prod_go",
          stripePriceId: "price_go",
        });
      }),
    );
    const provider = options.provider.connect(right, app, catalog);
    const { customerId, planId, intervalCount } = input;
    yield* executeSubscribe(
      {
        db: right,
        tables: app,
        catalog,
        on: undefined,
        destinations: { approvedReturnOrigins: [origin], returnUrlBase: undefined },
        provider,
      },
      { customerId, planId, intervalCount },
      undefined,
      Option.none(),
    );
    expect((yield* report({ db: left, tables: app, plans: [go] }, usage)).success).toBe(true);
    subscription.status = "unpaid";
    const restrict = provider.webhook(
      event("customer.subscription.updated", subscription),
      () => Effect.void,
    );
    expect(
      (yield* report({ db: beforeFirstCommit(left, restrict), tables: app, plans: [go] }, usage))
        .success,
    ).toBe(false);
    subscription.status = "active";
    yield* provider.webhook(
      event("customer.subscription.resumed", subscription),
      () => Effect.void,
    );
    expect((yield* check({ db: left, tables: app, plans: [go] }, usage)).balance).toEqual({
      remaining: 99n,
    });
    subscription.status = "canceled";
    const end = provider.webhook(
      event("customer.subscription.deleted", subscription),
      () => Effect.void,
    );
    expect(
      (yield* report({ db: beforeFirstCommit(left, end), tables: app, plans: [go] }, usage))
        .success,
    ).toBe(false);
    expect(yield* left.all(app.synza_entitlement)).toMatchObject([{ balance: 99n }]);
  }),
);

// @lat: [[subscription#Cancel and move to Free]]
it.each(["none", "explicit", "ineligible", "pending", "cleared"] as const)(
  "ends once with %s fallback and retains original attribution",
  async (scenario) => {
    const { options, subscription, event, calls, invoice } = checkout();
    const jazz = createJazz({ app, permissions, store: memory() });
    const notices: string[] = [];
    const [free] = options.plans;
    const captured = {
      ...free,
      id: "captured",
      group: scenario === "ineligible" ? "other" : "base",
      default: false,
      includes: [{ ...free.includes[0], limit: 31 }],
    };
    const billing = createSynza({
      ...options,
      plans: scenario === "none" ? [go] : [free, go],
      storage: { type: "host", load: () => ({ jazz, app }) },
      on: {
        "*": ({ event }) => {
          notices.push(event.name);
        },
      },
    });
    try {
      await billing.publishCatalog({ approve: () => true });
      await billing.upsertCustomer({ id: "org" });
      subscription.cancel_at = 4000000000;
      expect(await billing.subscribe(direct)).toEqual(accepted);
      await billing.report(usage);
      const id = subscription.metadata.synza_subscription_id;
      const [source] = await jazz.db.all(app.synza_subscription.where({ id }));
      const original = await jazz.db.all(app.synza_entitlement.where({ subscriptionId: id }));
      let selected: string | undefined;
      if (scenario !== "none") {
        // Retain a selection no longer present in the host catalog.
        await Effect.runPromise(
          retainCatalog(Jazz.fromDb(jazz.db), app, prepareCatalog([captured], "usd")),
        );
        const [version] = await jazz.db.all(app.synza_plan_version.where({ planId: "captured" }));
        const target = await Effect.runPromise(
          Jazz.fromDb(jazz.db).serializableTransaction((tx) =>
            tx.insert(app.synza_subscription, {
              sourceAssignmentId: id,
              customerId: source.customerId,
              planVersionId: version.id,
              phase: scenario === "pending" ? "pending" : "scheduled",
              timing: "periodEnd",
              boundaryAt: source.accessEndsAt,
            }),
          ),
        );
        selected = target.id;
      }
      // @lat: [[subscription#Cancel and move to Free]]
      if (scenario === "explicit") {
        subscription.cancel_at = 4100000000;
        expect(
          (await billing.handler(event("customer.subscription.updated", subscription))).status,
        ).toBe(204);
        expect(await jazz.db.all(app.synza_subscription.where({ id: selected }))).toMatchObject([
          { phase: "scheduled", boundaryAt: new Date(4100000000000) },
        ]);
      }
      // @lat: [[subscription#Resume]]
      if (scenario === "cleared") {
        subscription.cancel_at = null;
        expect(
          (await billing.handler(event("customer.subscription.updated", subscription))).status,
        ).toBe(204);
        expect(await jazz.db.all(app.synza_subscription.where({ id: selected }))).toMatchObject([
          { phase: "closed" },
        ]);
        expect((await billing.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
          { planId: "go", cancellationScheduledFor: null },
        ]);
        expect((await billing.check(usage)).balance).toEqual({ remaining: 99n });
      }
      notices.length = calls.length = 0;
      Object.assign(subscription, { metadata: {}, status: "canceled", items: null, ended_at: 300 });
      const deliver = () => billing.handler(event("customer.subscription.deleted", subscription));
      expect((await deliver()).status).toBe(204);
      const fallback = scenario === "explicit" || scenario === "cleared";
      expect(
        (await billing.getCustomer({ id: "org" }))?.subscriptions.map((s) => s.planId),
      ).toEqual(fallback ? [scenario === "explicit" ? "captured" : "free"] : []);
      if (fallback) expect((await billing.report(usage)).success).toBe(true);
      // @lat: [[webhookProcessing#Concurrency and ordering]]
      const assignments = await jazz.db.all(app.synza_subscription);
      const grants = await jazz.db.all(app.synza_entitlement);
      expect((await deliver()).status).toBe(204);
      expect((await billing.handler(event("invoice.paid", invoice))).status).toBe(204);
      expect(await jazz.db.all(app.synza_subscription)).toEqual(assignments);
      expect(await jazz.db.all(app.synza_entitlement)).toEqual(grants);
      expect((await billing.check(usage)).balance).toEqual(
        fallback ? { remaining: scenario === "explicit" ? 30n : 9n } : null,
      );
      expect(await jazz.db.all(app.synza_entitlement.where({ subscriptionId: id }))).toEqual(
        original,
      );
      expect(await jazz.db.all(app.synza_stripe_subscription)).toMatchObject([
        {
          currentAssignmentId: id,
          status: "canceled",
          stripeInvoiceId: invoice.id,
          endedAt: new Date(300000),
        },
      ]);
      expect(
        await jazz.db.all(app.synza_activity_log.where({ kind: "subscription.ended" })),
      ).toHaveLength(scenario === "explicit" ? 0 : 1);
      if (scenario === "explicit") {
        expect(await jazz.db.all(app.synza_subscription.where({ id: selected }))).toMatchObject([
          { phase: "accepted", eligibility: "eligible", endedAt: null },
        ]);
        expect(
          await jazz.db.all(app.synza_activity_log.where({ subscriptionId: selected })),
        ).toMatchObject([{ kind: "subscription.replaced", details: { sourceAssignmentId: id } }]);
      }
      expect(notices).toEqual(["customer.updated", "invoice.updated"]);
      expect(calls.every((call) => call === "GET /v1/subscriptions/sub_one")).toBe(true);
    } finally {
      await billing.close();
      await jazz.close();
    }
  },
);

// @lat: [[customer#Free defaults]]
it("uses the current published Free default at termination, not the default at Start", async () => {
  const { options, subscription, event } = checkout();
  const jazz = createJazz({ app, permissions, store: memory() });
  const storage = { type: "host", load: () => ({ jazz, app }) } as const;
  const original = createSynza({ ...options, storage });
  const [free] = options.plans;
  const current = createSynza({
    ...options,
    storage,
    plans: [{ ...free, id: "basic", includes: [{ ...free.includes[0], limit: 23 }] }, go],
  });
  try {
    await original.publishCatalog({ approve: () => true });
    await original.upsertCustomer({ id: "org" });
    expect(await original.subscribe(direct)).toEqual(accepted);
    await current.publishCatalog({ approve: () => true });
    subscription.status = "canceled";
    expect(
      (await current.handler(event("customer.subscription.deleted", subscription))).status,
    ).toBe(204);
    expect((await current.getCustomer({ id: "org" }))?.subscriptions).toMatchObject([
      { planId: "basic" },
    ]);
    expect((await current.check(usage)).balance).toEqual({ remaining: 23n });
  } finally {
    await current.close();
    await original.close();
    await jazz.close();
  }
});
