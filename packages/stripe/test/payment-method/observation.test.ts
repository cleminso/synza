import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";

import { billingTransaction } from "synza/effect";

import { consumePaymentMethodObservation } from "#payment-method/consumeNotification.ts";
import {
  PaymentMethodObservationChanged,
  preparePaymentMethodObservation,
} from "#payment-method/observation.service.ts";
import { claimWebhookEvent, recordWebhookFailure } from "#webhook/attempts.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import {
  assertCompactedWebhookWork,
  billingState,
  openWebhookStore,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  paymentObservationFixture,
  receivePaymentClaim,
} from "../fixtures/paymentMethodObservation.fixture.ts";

// @lat: [[stripeSchema#Stripe tables#Saved payment method]]
it.effect("accepts complete card and non-card summaries without changing billing state", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const f = yield* paymentObservationFixture(db);
    const before = yield* billingState(db);
    for (const type of ["card", "us_bank_account"]) {
      f.transport.paymentMethod.type = type;
      const claim = yield* receivePaymentClaim(db, f.paymentInput(`evt_${type}`));
      yield* consumePaymentMethodObservation(f.options, claim);
      const after = yield* billingState(db);
      assert.lengthOf(after.paymentMethods, 1);
      const stored = after.paymentMethods[0]!;
      assert.strictEqual(stored.customerId, f.seed.customerRowId);
      assert.strictEqual(stored.paymentMethodId, "pm_saved");
      assert.strictEqual(stored.type, type);
      assert.deepStrictEqual(
        [stored.cardBrand, stored.cardLast4, stored.cardExpMonth, stored.cardExpYear],
        type === "card" ? ["visa", "4242", 12, 2035] : [null, null, null, null],
      );
      assert.isNull(stored.detachedAt);
      assert.isString(stored.observationRevision);
      assert.instanceOf(stored.syncedAt, Date);
      assert.deepStrictEqual(after.customers, before.customers);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
      assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
      assert.strictEqual(
        after.webhookEvents.find((row) => row.id === claim.eventRowId)!.status,
        "processed",
      );
      assertCompactedWebhookWork(after.webhookEvents.find((row) => row.id === claim.eventRowId)!);
      const reads = f.transport.requests.length;
      yield* consumePaymentMethodObservation(f.options, claim);
      assert.deepStrictEqual(yield* billingState(db), after);
      assert.strictEqual(f.transport.requests.length, reads);
    }
    assert(f.transport.requests.every((request) => request.method === "GET"));
  }),
);

// @lat: [[stripeNotifications#Notifications and reconciliation#Agreed rule]]
it.effect("retains ownerless detachment of a known method and rejects later restoration", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const f = yield* paymentObservationFixture(db);
    yield* consumePaymentMethodObservation(
      f.options,
      yield* receivePaymentClaim(db, f.paymentInput("evt_attached")),
    );
    f.transport.paymentMethod.customer = null;
    yield* consumePaymentMethodObservation(
      f.options,
      yield* receivePaymentClaim(db, f.paymentInput("evt_detached", true)),
    );
    const detached = (yield* billingState(db)).paymentMethods;
    assert.lengthOf(detached, 1);
    assert.instanceOf(detached[0]!.detachedAt, Date);
    for (const type of ["payment_method.updated", "payment_method.attached"] as const) {
      f.transport.paymentMethod.customer = f.seed.stripeCustomerId;
      const input = f.paymentInput(`evt_late_${type}`);
      yield* consumePaymentMethodObservation(
        f.options,
        yield* receivePaymentClaim(db, {
          ...input,
          type,
        }),
      );
      const rows = (yield* billingState(db)).paymentMethods;
      assert.lengthOf(rows, 1);
      assert.deepStrictEqual(rows[0]!.detachedAt, detached[0]!.detachedAt);
      assert.strictEqual(rows[0]!.customerId, f.seed.customerRowId);
    }
  }),
);

// @lat: [[stripeNotifications#Notifications and reconciliation#Agreed rule]]
it.effect("keeps detachment before any local attachment without inventing an owner", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const f = yield* paymentObservationFixture(db);
    f.transport.paymentMethod.customer = null;
    const claim = yield* receivePaymentClaim(db, f.paymentInput("evt_detach_first", true));
    yield* consumePaymentMethodObservation(f.options, claim);
    const detached = yield* billingState(db);
    assert.lengthOf(detached.paymentMethods, 0);
    assert.strictEqual(detached.webhookEvents[0]!.status, "processed");
    assert.strictEqual(detached.webhookEvents[0]!.paymentMethodId, "pm_saved");
    assertCompactedWebhookWork(detached.webhookEvents[0]!);
    f.transport.paymentMethod.customer = f.seed.stripeCustomerId;
    yield* consumePaymentMethodObservation(
      f.options,
      yield* receivePaymentClaim(db, f.paymentInput("evt_late_attach")),
    );
    assert.lengthOf((yield* billingState(db)).paymentMethods, 0);
  }),
);

// @lat: [[stripeNotifications#Notifications and reconciliation#Agreed rule]]
it.effect("pending and blocked detach receipts fence an already prepared attachment", () =>
  Effect.gen(function* () {
    for (const status of ["pending", "blocked"] as const) {
      const db = yield* openWebhookStore();
      const f = yield* paymentObservationFixture(db);
      const prepared = yield* preparePaymentMethodObservation(
        f.options,
        f.paymentInput("evt_prepare"),
      );
      const receipt = yield* receiveWebhookEvent(f.options, f.paymentInput("evt_detach", true));
      if (status === "blocked") {
        const claim = (yield* claimWebhookEvent(f.options, receipt))!;
        yield* recordWebhookFailure(f.options, { ...claim, failure: "evidence_unavailable" });
      }
      const before = yield* billingState(db);
      // A terminal no-op or a rejected preparation is safe. Neither may restore
      // an active association while verified detachment awaits processing.
      yield* Effect.result(billingTransaction(db, (tx) => prepared.accept(tx)));
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.lengthOf(before.paymentMethods, 0);
      assert.strictEqual(before.webhookEvents[0]!.status, status);
    }
  }),
);

// @lat: [[stripeSchema#Stripe tables#Saved payment method]]
it.effect(
  "rejects malformed owner, destination and card evidence without completing receipts",
  () =>
    Effect.gen(function* () {
      const patches = [
        { customer: "cus_other" },
        { customer: null },
        { livemode: true },
        { card: { brand: "visa", last4: "4242", exp_month: null, exp_year: 2035 } },
      ];
      for (const [index, patch] of patches.entries()) {
        const db = yield* openWebhookStore();
        const f = yield* paymentObservationFixture(db);
        Object.assign(f.transport.paymentMethod, patch);
        const claim = yield* receivePaymentClaim(db, f.paymentInput(`evt_invalid_${index}`));
        const before = yield* billingState(db);
        assert.strictEqual(
          (yield* Effect.result(consumePaymentMethodObservation(f.options, claim)))._tag,
          "Failure",
        );
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.strictEqual(before.webhookEvents[0]!.status, "processing");
      }
    }),
);

// @lat: [[customers#Removal]]
// @lat: [[stripeSchema#Stripe tables#Saved payment method]]
it.effect("does not create active associations for unknown or disabled Customers", () =>
  Effect.gen(function* () {
    for (const state of ["unknown", "disabled"]) {
      const db = yield* openWebhookStore();
      const f = yield* paymentObservationFixture(db);
      if (state === "unknown") {
        const association = (yield* db.all(app.synza_stripe_customer))[0]!;
        yield* billingTransaction(db, (tx) =>
          tx.update(app.synza_stripe_customer, association.id, {
            stripeCustomerId: null,
          }),
        );
      } else {
        yield* billingTransaction(db, (tx) =>
          tx.update(app.synza_customers, f.seed.customerRowId, {
            removalId: crypto.randomUUID(),
          }),
        );
      }
      const claim = yield* receivePaymentClaim(db, f.paymentInput(`evt_${state}`));
      const before = yield* billingState(db);
      yield* Effect.result(consumePaymentMethodObservation(f.options, claim));
      const after = yield* billingState(db);
      assert.lengthOf(
        after.paymentMethods.filter((row) => row.detachedAt === null),
        0,
      );
      assert.deepStrictEqual(after.customers, before.customers);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      assert.deepStrictEqual(after.stripeCustomers, before.stripeCustomers);
    }
  }),
);

// @lat: [[stripeSchema#Stripe tables#Lookup and uniqueness constraints]]
it.effect("rejects a stale prepared summary after a newer accepted observation", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const f = yield* paymentObservationFixture(db);
    const stale = yield* preparePaymentMethodObservation(f.options, f.paymentInput("evt_old"));
    f.transport.paymentMethod.card = {
      brand: "mastercard",
      last4: "4444",
      exp_month: 1,
      exp_year: 2036,
    };
    const fresh = yield* preparePaymentMethodObservation(f.options, f.paymentInput("evt_new"));
    yield* billingTransaction(db, (tx) => fresh.accept(tx));
    const before = yield* billingState(db);
    assert.strictEqual(
      (yield* Effect.result(billingTransaction(db, (tx) => stale.accept(tx))))._tag,
      "Failure",
    );
    assert.deepStrictEqual(yield* billingState(db), before);
    assert.strictEqual(before.paymentMethods[0]!.cardLast4, "4444");
  }),
);

// @lat: [[stripeSchema#Stripe tables#Lookup and uniqueness constraints]]
it.effect("concurrent first observations accept one association, not duplicate rows", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const f = yield* paymentObservationFixture(db);
    const first = yield* preparePaymentMethodObservation(f.options, f.paymentInput("evt_first"));
    const second = yield* preparePaymentMethodObservation(f.options, f.paymentInput("evt_second"));
    const before = yield* billingState(db);
    const results = yield* Effect.all(
      [
        Effect.result(billingTransaction(db, (tx) => first.accept(tx))),
        Effect.result(billingTransaction(db, (tx) => second.accept(tx))),
      ],
      { concurrency: "unbounded" },
    );
    assert.lengthOf(
      results.filter((result) => result._tag === "Success"),
      1,
    );
    assert.lengthOf(
      results.filter((result) => result._tag === "Failure"),
      1,
    );
    for (const result of results) {
      if (result._tag === "Failure")
        assert(result.failure instanceof PaymentMethodObservationChanged);
    }
    const after = yield* billingState(db);
    const methods = after.paymentMethods;
    assert.lengthOf(methods, 1);
    assert.strictEqual(methods[0]!.paymentMethodId, "pm_saved");
    assert.strictEqual(methods[0]!.customerId, f.seed.customerRowId);
    assert.deepStrictEqual({ ...after, paymentMethods: before.paymentMethods }, before);
  }),
);

// @lat: [[stripeSchema#Stripe tables#Webhook event]]
it.effect("rejects changed retained input during provider reads without accepting a summary", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const f = yield* paymentObservationFixture(db);
    const input = f.paymentInput("evt_input_changed");
    const claim = yield* receivePaymentClaim(db, input);
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
    f.transport.beforeRead = () =>
      runWithServices(
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
    yield* Effect.gen(function* () {
      const worker = yield* Effect.forkChild(
        Effect.result(consumePaymentMethodObservation(f.options, claim)),
      );
      yield* Deferred.await(entered);
      yield* billingTransaction(db, (tx) =>
        tx.update(app.synza_stripe_webhook_event, claim.eventRowId, {
          paymentMethodId: "pm_substituted",
        }),
      );
      const before = yield* billingState(db);
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual((yield* Fiber.join(worker))._tag, "Failure");
      assert.deepStrictEqual(yield* billingState(db), before);
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
  }),
);

// @lat: [[stripeExecution#Processing and recovery decisions]]
it.effect("rolls back a summary on completion failure and reenters with the same claim", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const f = yield* paymentObservationFixture(db);
    const claim = yield* receivePaymentClaim(db, f.paymentInput("evt_rollback"));
    const before = yield* billingState(db);
    let injected = false;
    const failing: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction((tx) =>
          body({
            ...tx,
            update: Effect.fnUntraced(function* (table, id, data, options) {
              yield* tx.update(table, id, data, options);
              if (id === claim.eventRowId) {
                injected = true;
                return yield* new JazzError({
                  operation: "update",
                  cause: new Error("Injected completion failure."),
                });
              }
            }),
          }),
        ),
    };
    assert.strictEqual(
      (yield* Effect.result(consumePaymentMethodObservation({ ...f.options, db: failing }, claim)))
        ._tag,
      "Failure",
    );
    assert.isTrue(injected);
    assert.deepStrictEqual(yield* billingState(db), before);
    yield* consumePaymentMethodObservation(f.options, claim);
    const after = yield* billingState(db);
    assert.lengthOf(after.paymentMethods, 1);
    const method = after.paymentMethods[0]!;
    assert.deepInclude(method, {
      paymentMethodId: "pm_saved",
      customerId: f.seed.customerRowId,
      type: "card",
      cardBrand: "visa",
      cardLast4: "4242",
      cardExpMonth: 12,
      cardExpYear: 2035,
      detachedAt: null,
    });
    assert.isString(method.observationRevision);
    assert.instanceOf(method.syncedAt, Date);
    assert.lengthOf(after.webhookEvents, 1);
    const originalReceipt = before.webhookEvents[0]!;
    const receipt = after.webhookEvents[0]!;
    assert.deepInclude(receipt, {
      id: claim.eventRowId,
      eventId: "evt_rollback",
      type: originalReceipt.type,
      kind: originalReceipt.kind,
      accountId: originalReceipt.accountId,
      livemode: originalReceipt.livemode,
      apiVersion: originalReceipt.apiVersion,
      receivedAt: originalReceipt.receivedAt,
      attemptCount: originalReceipt.attemptCount,
      status: "processed",
      claimId: null,
      claimedAt: null,
      nextAttemptAt: null,
      blockedReason: null,
    });
    assert.instanceOf(receipt.processedAt, Date);
    assert.isFalse(Object.hasOwn(receipt, "recordedAt"));
    assert.isFalse(Object.hasOwn(receipt, "error"));
    assertCompactedWebhookWork(receipt);
    assert.deepStrictEqual(
      { ...after, paymentMethods: before.paymentMethods, webhookEvents: before.webhookEvents },
      before,
    );
    const reads = f.transport.requests.length;
    yield* consumePaymentMethodObservation(f.options, claim);
    assert.deepStrictEqual(yield* billingState(db), after);
    assert.strictEqual(f.transport.requests.length, reads);
  }),
);
