import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { report } from "../../../synza/src/entitlement/usage.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";
import { apiError, fixture, free, go, setup, usage } from "./fixture.ts";

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect(
  "cancellation before activation closes the selection even when the initial invoice is paid",
  () =>
    Effect.gen(function* () {
      const { db, subscription, start, deliver, metadata } = yield* fixture;
      subscription.status = "incomplete";
      assert.strictEqual((yield* start()).status, "pending");
      subscription.status = "canceled";
      subscription.cancel_at_period_end = true;
      Object.assign(subscription, { cancel_at: 2592001 });
      yield* deliver("evt_cancel", "customer.subscription.deleted");
      const [target] = yield* db.all(app.synza_subscription);
      assert.deepInclude(target, {
        id: metadata.synza_subscription_id,
        phase: "closed",
        activatedAt: null,
      });
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      const [link] = yield* db.all(app.synza_stripe_subscription);
      assert.deepInclude(link, {
        stripeInvoiceId: "in_go",
        stripeSubscriptionId: "sub_go",
        currentAssignmentId: null,
      });
      const [display] = yield* db.all(app.synza_stripe_invoice);
      assert.strictEqual(display.status, "paid");
      assert.lengthOf(
        yield* db.all(app.synza_activity_log.where({ kind: "subscription.selection_closed" })),
        1,
      );
      assert.lengthOf(
        yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })),
        1,
      );
    }),
);

// @lat: [[subscription#New subscriptions#Activation]]
it.effect.each([{ schedule: "sub_sched_go" }, { pending_update: { expires_at: 2592001 } }])(
  "activates paid current terms despite a future change %j",
  (intent) =>
    Effect.gen(function* () {
      const { db, start, subscription } = yield* fixture;
      Object.assign(subscription, intent);
      assert.strictEqual((yield* start()).status, "accepted");
      assert.isTrue((yield* report(db, app, [], usage)).success);
    }),
);

// @lat: [[subscription#New subscriptions#Activation]]
it.effect.each([
  { cancel_at: 3600, cancel_at_period_end: false, cutoff: 3600 },
  { cancel_at: null, cancel_at_period_end: true, cutoff: 2592001 },
])(
  "recovers paid Start with access only until $cutoff",
  ({ cancel_at, cancel_at_period_end, cutoff }) =>
    Effect.gen(function* () {
      const { db, start, deliver, subscription, state, metadata } = yield* fixture;
      state.createResponse = apiError;
      assert.strictEqual((yield* Effect.flip(start()))._tag, "DirectDispatchUnknown");
      const subscriptionId = metadata.synza_subscription_id;
      Object.assign(subscription, { cancel_at, cancel_at_period_end });
      yield* deliver("evt_recovery", "invoice.paid");
      const [binding] = yield* db.all(app.synza_stripe_subscription);
      assert.deepInclude(binding, {
        pendingSubscriptionId: null,
        stripeSubscriptionId: "sub_go",
        stripeInvoiceId: "in_go",
        currentAssignmentId: subscriptionId,
      });
      const [receipt] = yield* db.all(app.synza_stripe_webhook_event);
      assert.strictEqual(receipt.status, "processed");
      assert.isTrue((yield* report(db, app, [], usage)).success);
      const [grant] = yield* db.all(app.synza_entitlement);
      assert.deepInclude(grant, { subscriptionId, balance: 26n });
      yield* deliver("evt_duplicate", "invoice.paid");
      assert.deepStrictEqual(yield* db.all(app.synza_entitlement), [grant]);
      yield* TestClock.adjust(cutoff * 1000 - 1);
      assert.isTrue((yield* report(db, app, [], usage)).success);
      yield* TestClock.adjust(1);
      assert.isFalse((yield* report(db, app, [], usage)).success);
      assert.strictEqual(state.creates, 1);
    }),
);

// @lat: [[subscription#New subscriptions#Activation]]
it.effect.each(["cancel_at", "cancel_at_period_end"])(
  "does not assume unlimited access when %s is missing",
  (field) =>
    Effect.gen(function* () {
      const { db, subscription, start } = yield* fixture;
      Reflect.deleteProperty(subscription, field);
      assert.strictEqual((yield* Effect.flip(start()))._tag, "InvalidStripeResponse");
      assert.isEmpty(yield* db.all(app.synza_entitlement));
    }),
);

// @lat: [[subscription#New subscriptions#Activation]]
it.effect("does not activate paid terms at the verified cutoff", () =>
  Effect.gen(function* () {
    const { db, start, subscription } = yield* fixture;
    Object.assign(subscription, { cancel_at: 3600 });
    yield* TestClock.adjust("1 hour");
    assert.strictEqual((yield* start()).status, "pending");
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[webhook#Supported events]]
it.effect("does not complete an update that requires post-activation cancellation work", () =>
  Effect.gen(function* () {
    const { db, start, deliver, subscription } = yield* fixture;
    yield* start();
    subscription.cancel_at_period_end = true;
    assert.strictEqual(
      (yield* Effect.flip(deliver("evt_cancel", "customer.subscription.updated")))._tag,
      "UnresolvedEvent",
    );
    assert.isEmpty(yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })));
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect("uses the fresh expanded initial invoice but never substitutes a later invoice", () =>
  Effect.gen(function* () {
    const { db, start, state, invoice, subscription } = yield* fixture;
    state.readSubscription = (query) =>
      Response.json(
        query.get("expand[0]") === "latest_invoice"
          ? { ...subscription, latest_invoice: invoice }
          : subscription,
      );
    state.invoiceResponse = apiError;
    subscription.status = "incomplete";
    assert.strictEqual((yield* start()).status, "pending");
    subscription.status = "active";
    const initial = { ...invoice, status: "open", amount_remaining: 400, amount_paid: 0 };
    invoice.id = "in_later";
    state.invoiceResponse = () => Response.json(initial);
    assert.strictEqual((yield* Effect.flip(start()))._tag, "PaymentRequired");
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    invoice.id = "in_go";
    assert.strictEqual((yield* start()).status, "accepted");
    assert.lengthOf(yield* db.all(app.synza_entitlement), 1);
    assert.strictEqual(state.creates, 1);
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect.each([0, 400])("activates a paid initial invoice with total %i and no cash", (total) =>
  Effect.gen(function* () {
    const { db, start, invoice, deliver, metadata, planVersionId, state } = yield* fixture;
    invoice.total = total;
    invoice.amount_paid = 0;
    assert.deepStrictEqual(yield* start(), { status: "accepted", paymentUrl: null });
    assert.isEmpty(yield* db.all(app.synza_stripe_invoice));
    const [target] = yield* db.all(app.synza_subscription);
    assert.deepInclude(target, {
      id: metadata.synza_subscription_id,
      planVersionId,
      phase: "accepted",
      eligibility: "eligible",
    });
    yield* report(db, app, [], usage);
    yield* deliver("evt_paid", "invoice.paid");
    yield* deliver("evt_created", "customer.subscription.created");
    const grants = yield* db.all(app.synza_entitlement);
    assert.lengthOf(grants, 1);
    assert.deepInclude(grants[0], { balance: 26n, subscriptionId: target.id });
    const activations = yield* db.all(
      app.synza_activity_log.where({ kind: "subscription.activated" }),
    );
    assert.lengthOf(activations, 1);
    assert.deepInclude(activations[0], {
      subscriptionId: target.id,
      planVersionId,
      details: { interval: "month", intervalCount: 1 },
    });
    const [link] = yield* db.all(app.synza_stripe_subscription);
    assert.deepInclude(link, {
      currentAssignmentId: target.id,
      pendingSubscriptionId: null,
      stripeSubscriptionId: "sub_go",
      stripeSubscriptionItemId: "si_go",
      stripeInvoiceId: "in_go",
    });
    const [display] = yield* db.all(app.synza_stripe_invoice);
    assert.deepInclude(display, { amount: BigInt(total), amountPaid: 0n });
    assert.strictEqual(state.creates, 1);
  }),
);

// @lat: [[invoice#Payment attention]]
it.effect("offers SDK authentication when the hosted invoice cannot be displayed", () =>
  Effect.gen(function* () {
    const { db, requireAuthentication, intent, invoice, start } = yield* fixture;
    requireAuthentication();
    // @lat: [[billingApi#Shared representations]]
    invoice.hosted_invoice_url = "https://pay.test/current";
    invoice.total = Number.MAX_SAFE_INTEGER + 1;
    const result = yield* start();
    assert(result.status === "interaction_required");
    assert.isNull(result.invoice);
    assert.deepStrictEqual(result.requiredAction, {
      type: "use_stripe_sdk",
      paymentIntentId: intent.id,
      clientSecret: intent.client_secret,
    });
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[invoice#Payment attention]]
it.effect("keeps the first action per condition across retries and delivery", () =>
  Effect.gen(function* () {
    const { db, requireAuthentication, intent, invoice, start, deliver, state } = yield* fixture;
    requireAuthentication();
    const problems = app.synza_activity_log.where({ kind: "invoice.attention_required" });
    assert.strictEqual((yield* start()).status, "interaction_required");
    const first = yield* db.all(problems);
    assert.lengthOf(first, 1);
    assert.deepStrictEqual(first[0].details, {
      invoiceId: invoice.id,
      condition: "authentication_required",
      action: "authenticate",
    });
    intent.latest_charge = "ch_retry";
    invoice.hosted_invoice_url = "https://pay.test/current";
    const hosted = yield* start();
    assert(hosted.status === "interaction_required");
    assert.deepStrictEqual(hosted.invoice, {
      invoiceId: invoice.id,
      currency: "usd",
      status: "open",
      totalAmount: 400,
      hostedUrl: invoice.hosted_invoice_url,
    });
    assert.isNull(hosted.requiredAction);
    assert.notInclude(JSON.stringify(hosted), intent.client_secret);
    yield* deliver("evt_action", "invoice.payment_action_required");
    assert.deepStrictEqual(yield* db.all(problems), first);
    intent.status = "requires_payment_method";
    invoice.hosted_invoice_url = null;
    const failure = yield* Effect.flip(start());
    assert.strictEqual(failure._tag, "PaymentRequired");
    assert.notInclude(JSON.stringify(failure), intent.client_secret);
    const conditions = yield* db.all(problems);
    assert.sameDeepMembers(
      conditions.map((row) => row.details),
      [
        first[0].details,
        { invoiceId: invoice.id, condition: "payment_failed", action: "payment_required" },
      ],
    );
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.strictEqual(state.creates, 1);
  }),
);

// @lat: [[invoice#Payment attention]]
it.effect("keeps finalization correction when invoice display conversion fails", () =>
  Effect.gen(function* () {
    const { db, invoice, start, deliver } = yield* fixture;
    Object.assign(invoice, {
      status: "draft",
      total: 0.5,
      last_finalization_error: { type: "invalid_request_error", message: "private diagnostic" },
    });
    const failure = yield* Effect.flip(start());
    assert.deepInclude(failure, {
      _tag: "FinalizationFailed",
      invoiceId: invoice.id,
      action: "correct_finalization",
    });
    assert.notInclude(JSON.stringify(failure), "private diagnostic");
    yield* deliver("evt_draft", "invoice.finalization_failed");
    const attention = yield* db.all(
      app.synza_activity_log.where({ kind: "invoice.attention_required" }),
    );
    assert.deepStrictEqual(
      attention.map((row) => row.details),
      [{ invoiceId: invoice.id, condition: "finalization_failed", action: "correct_finalization" }],
    );
    assert.isEmpty(yield* db.all(app.synza_stripe_invoice));
    invoice.status = "paid";
    yield* deliver("evt_paid", "invoice.paid");
    assert.lengthOf(yield* db.all(app.synza_entitlement), 1);
    assert.isEmpty(yield* db.all(app.synza_stripe_invoice));
    assert.lengthOf(
      yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })),
      2,
    );
  }),
);

// @lat: [[subscription#Pending payments and unknown outcomes]]
it.effect("closes only a terminal Start and does not reopen on late settlement", () =>
  Effect.gen(function* () {
    const { db, invoice, subscription, start, deliver } = yield* fixture;
    subscription.status = "incomplete";
    invoice.status = "void";
    assert.strictEqual((yield* start()).status, "pending");
    yield* deliver("evt_void", "invoice.voided");
    assert.lengthOf(yield* db.all(app.synza_subscription.where({ phase: "pending" })), 1);
    subscription.status = "incomplete_expired";
    yield* deliver("evt_expired", "customer.subscription.updated");
    invoice.status = "paid";
    subscription.status = "active";
    yield* deliver("evt_late", "invoice.paid");
    assert.lengthOf(yield* db.all(app.synza_subscription.where({ phase: "closed" })), 1);
    assert.lengthOf(
      yield* db.all(app.synza_activity_log.where({ kind: "subscription.selection_closed" })),
      1,
    );
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    const [display] = yield* db.all(app.synza_stripe_invoice);
    assert.strictEqual(display.status, "paid");
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect("refuses activation without item pagination evidence", () =>
  Effect.gen(function* () {
    const { start, subscription, db } = yield* fixture;
    Reflect.deleteProperty(subscription.items, "has_more");
    assert.strictEqual((yield* Effect.flip(start()))._tag, "InvalidStripeResponse");
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[stripe#Verification by operation]]
it.effect.each([
  { price: { id: "price_other" } },
  { item: { quantity: 2 } },
  { price: { recurring: { interval: "month", interval_count: 3 } } },
  { invoice: { customer: "cus_other" } },
  { subscription: { currency: "eur" } },
  { invoice: { billing_reason: "subscription_cycle" } },
  { items: { has_more: true } },
  { parent: { metadata: { synza_subscription_id: "other" } } },
])("refuses mismatched evidence despite settlement: %j", (change) =>
  Effect.gen(function* () {
    const { db, start, deliver, subscription, item, invoice } = yield* fixture;
    Object.assign(subscription, change.subscription);
    Object.assign(subscription.items, change.items);
    Object.assign(item, change.item);
    Object.assign(item.price, change.price);
    Object.assign(invoice, change.invoice);
    Object.assign(invoice.parent.subscription_details, change.parent);
    assert.strictEqual((yield* Effect.flip(start()))._tag, "DirectMismatch");
    assert.strictEqual(
      (yield* Effect.flip(deliver("evt_wrong", "invoice.paid")))._tag,
      "DirectMismatch",
    );
    assert.isEmpty(yield* db.all(app.synza_stripe_webhook_event.where({ status: "processed" })));
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.lengthOf(yield* db.all(app.synza_subscription.where({ phase: "pending" })), 1);
  }),
);

// @lat: [[invoice#Payment attention]]
it.effect("records hosted payment failure once across multiple attempts", () =>
  Effect.gen(function* () {
    const { db, invoice, subscription, start, deliver } = yield* fixture;
    invoice.status = "open";
    invoice.amount_remaining = 400;
    invoice.amount_paid = 0;
    invoice.hosted_invoice_url = "https://invoice.stripe.com/i/go";
    subscription.status = "incomplete";
    invoice.attempted = false;
    invoice.attempt_count = 0;
    const result = yield* start();
    assert(result.status === "interaction_required");
    assert.strictEqual(result.invoice?.hostedUrl, invoice.hosted_invoice_url);
    const problems = app.synza_activity_log.where({ kind: "invoice.attention_required" });
    assert.isEmpty(yield* db.all(problems));
    invoice.attempted = true;
    invoice.attempt_count = 1;
    yield* deliver("evt_failed", "invoice.payment_failed");
    invoice.attempt_count = 2;
    yield* deliver("evt_failed_2", "invoice.payment_failed");
    const attention = yield* db.all(problems);
    assert.lengthOf(attention, 1);
    assert.deepInclude(attention[0].details, {
      condition: "payment_failed",
      action: "hosted_invoice",
    });
    assert.notInclude(JSON.stringify(attention[0].details), invoice.hosted_invoice_url);
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[subscription#Change a Plan#Replacement allowances]]
it.effect("keeps Free deductions until payment and terms apply, then replaces exactly once", () =>
  Effect.gen(function* () {
    const db = yield* memoryDatabase({ app, permissions });
    const { invoice, subscription, start, deliver, state, metadata } = yield* setup(db, [go, free]);
    const [source] = yield* db.all(app.synza_subscription);
    yield* report(db, app, [], usage);
    subscription.status = "incomplete";
    Object.assign(invoice, {
      status: "open",
      amount_remaining: 400,
      amount_paid: 0,
      hosted_invoice_url: "https://pay.test/current",
    });
    assert.strictEqual((yield* start()).status, "interaction_required");
    const [grant] = yield* db.all(app.synza_entitlement);
    assert.deepInclude(grant, { subscriptionId: source.id, balance: 6n });
    Object.assign(invoice, { status: "paid", amount_remaining: 0, amount_paid: 400 });
    assert.strictEqual((yield* start()).status, "pending");
    assert.deepStrictEqual(yield* db.all(app.synza_entitlement), [grant]);
    assert.deepStrictEqual(yield* db.all(app.synza_subscription.where({ phase: "accepted" })), [
      source,
    ]);
    yield* TestClock.adjust("1 hour");
    subscription.status = "active";
    yield* deliver("evt_paid", "invoice.paid");
    yield* deliver("evt_paid", "invoice.paid");
    const [ended] = yield* db.all(app.synza_subscription.where({ id: source.id }));
    assert.deepStrictEqual(ended.endedAt, new Date(3600000));
    const assignments = yield* db.all(app.synza_subscription.where({ endedAt: null }));
    assert.lengthOf(assignments, 1);
    assert.deepInclude(assignments[0], {
      id: metadata.synza_subscription_id,
      customerId: source.customerId,
      phase: "accepted",
      sourceAssignmentId: source.id,
    });
    const old = yield* db.all(app.synza_entitlement.where({ subscriptionId: source.id }));
    assert.lengthOf(old, 1);
    assert.strictEqual(old[0].balance, 6n);
    const fresh = yield* db.all(
      app.synza_entitlement.where({ subscriptionId: metadata.synza_subscription_id }),
    );
    assert.lengthOf(fresh, 1);
    assert.deepInclude(fresh[0], { balance: 30n, nextResetAt: new Date((1 + 7 * 24) * 3600000) });
    assert.lengthOf(
      yield* db.all(app.synza_activity_log.where({ kind: "subscription.replaced" })),
      1,
    );
    assert.lengthOf(
      yield* db.all(app.synza_activity_log.where({ kind: "subscription.activated" })),
      1,
    );
    assert.isEmpty(yield* db.all(app.synza_activity_log.where({ kind: "subscription.ended" })));
    assert.strictEqual(state.creates, 1);
  }),
);

// @lat: [[invoice#Synchronize invoice observations]]
it.effect("displays an unattributed paid invoice without completing unresolved Start work", () =>
  Effect.gen(function* () {
    const { db, customerId, deliver, invoice, state } = yield* fixture;
    const failure = yield* Effect.flip(deliver("evt_unresolved", "invoice.paid"));
    assert.strictEqual(failure._tag, "UnresolvedEvent");
    const rows = yield* db.all(app.synza_stripe_invoice);
    assert.lengthOf(rows, 1);
    assert.deepInclude(rows[0], { customerId, stripeInvoiceId: invoice.id, status: "paid" });
    const [receipt] = yield* db.all(app.synza_stripe_webhook_event);
    assert.strictEqual(receipt.status, "failed");
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.strictEqual(state.creates, 0);
  }),
);
