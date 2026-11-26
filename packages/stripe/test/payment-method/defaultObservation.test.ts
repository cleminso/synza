import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { billingTransaction } from "synza/effect";
import {
  PaymentDefaultObservationChanged,
  preparePaymentDefaultObservation,
} from "../../src/payment-method/defaultObservation.service.ts";
import { consumePaymentDefaultObservation } from "../../src/payment-method/consumeNotification.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  paymentObservationFixture,
  receivePaymentClaim,
} from "../fixtures/paymentMethodObservation.fixture.ts";
import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";

// @lat: [[stripeSchema#Stripe tables#Customer association]]
it.effect(
  "sets and clears Customer defaults without replacing profile values or outbound checkpoints",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const f = yield* paymentObservationFixture(db);
      const association = (yield* db.all(app.synza_stripe_customer))[0]!;
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_customers, f.seed.customerRowId, {
            name: "Host name",
            email: "host@example.test",
            metadata: { host: "authoritative" },
          });
          yield* tx.update(app.synza_stripe_customer, association.id, {
            syncedName: "Confirmed name",
            syncedEmail: "confirmed@example.test",
            syncedMetadata: { host: "confirmed" },
            profileSyncedAt: association.recordedAt,
          });
        }),
      );
      const before = yield* billingState(db);
      for (const [index, defaultPaymentMethod] of [{ id: "pm_saved" }, null].entries()) {
        f.transport.customer.invoice_settings = { default_payment_method: defaultPaymentMethod };
        const claim = yield* receivePaymentClaim(
          db,
          f.defaultInput(`evt_customer_${index}`, "customer"),
        );
        yield* consumePaymentDefaultObservation(f.options, claim);
        const after = yield* billingState(db);
        const stored = after.stripeCustomers[0]!;
        assert.strictEqual(stored.defaultPaymentMethodId, defaultPaymentMethod?.id ?? null);
        assert.isString(stored.paymentDefaultRevision);
        assert.instanceOf(stored.syncedAt, Date);
        for (const key of [
          "syncedName",
          "syncedEmail",
          "syncedMetadata",
          "profileSyncedAt",
          "retainedRequests",
          "removalCleanup",
        ] as const) {
          assert.deepStrictEqual(stored[key], before.stripeCustomers[0]![key]);
        }
        assert.deepStrictEqual(after.customers, before.customers);
        assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        assert.lengthOf(after.paymentMethods, 0);
        assert.strictEqual(
          after.webhookEvents.find((row) => row.id === claim.eventRowId)!.status,
          "processed",
        );
      }
    }),
);

// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
it.effect(
  "sets and clears every matching target alias, not source-only operations or business facts",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const f = yield* paymentObservationFixture(db);
      const source = (yield* db.all(
        app.synza_stripe_subscription.where({ id: f.seed.sourceOperationId }),
      ))[0]!;
      const { id: _id, ...aliasData } = source;
      const alias = yield* billingTransaction(db, (tx) =>
        tx.insert(app.synza_stripe_subscription, {
          ...aliasData,
          requestKey: "historical-alias",
          outcome: "confirmedFailure",
        }),
      );
      const before = yield* billingState(db);
      assert.isNull(
        before.stripeSubscriptions.find((row) => row.id === f.seed.operationId)!.subscriptionId,
      );
      for (const [index, defaultPaymentMethod] of [{ id: "pm_saved" }, null].entries()) {
        f.transport.subscription.default_payment_method = defaultPaymentMethod;
        const claim = yield* receivePaymentClaim(
          db,
          f.defaultInput(`evt_subscription_${index}`, "subscription"),
        );
        yield* consumePaymentDefaultObservation(f.options, claim);
        const after = yield* billingState(db);
        for (const row of after.stripeSubscriptions) {
          const prior = before.stripeSubscriptions.find((value) => value.id === row.id)!;
          if (row.id === f.seed.sourceOperationId || row.id === alias.id) {
            assert.strictEqual(row.defaultPaymentMethodId, defaultPaymentMethod?.id ?? null);
            assert.isString(row.paymentDefaultRevision);
            assert.instanceOf(row.syncedAt, Date);
            const {
              defaultPaymentMethodId: _currentDefault,
              paymentDefaultRevision: _currentRevision,
              syncedAt: _currentSynced,
              updatedAt: _currentUpdated,
              ...business
            } = row;
            const {
              defaultPaymentMethodId: _default,
              paymentDefaultRevision: _revision,
              syncedAt: _synced,
              updatedAt: _updated,
              ...priorBusiness
            } = prior;
            assert.deepStrictEqual(business, priorBusiness);
          } else assert.deepStrictEqual(row, prior);
        }
        assert.deepStrictEqual(after.customers, before.customers);
        assert.deepStrictEqual(after.stripeCustomers, before.stripeCustomers);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        assert.strictEqual(
          after.webhookEvents.find((row) => row.id === claim.eventRowId)!.status,
          "processed",
        );
      }
    }),
);

// @lat: [[stripeSchema#Stripe tables#Lookup and uniqueness constraints]]
for (const resource of ["customer", "subscription"] as const) {
  it.effect(`rejects stale prepared ${resource} defaults after a competing observation`, () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const f = yield* paymentObservationFixture(db);
      const stale = yield* preparePaymentDefaultObservation(
        f.options,
        f.defaultInput("evt_old", resource),
      );
      f.transport.customer.invoice_settings = { default_payment_method: null };
      f.transport.subscription.default_payment_method = null;
      const fresh = yield* preparePaymentDefaultObservation(
        f.options,
        f.defaultInput("evt_new", resource),
      );
      yield* billingTransaction(db, (tx) => fresh.accept(tx, Effect.void));
      const before = yield* billingState(db);
      assert.strictEqual(
        (yield* Effect.result(billingTransaction(db, (tx) => stale.accept(tx, Effect.void))))._tag,
        "Failure",
      );
      assert.deepStrictEqual(yield* billingState(db), before);
      if (resource === "customer") assert.isNull(before.stripeCustomers[0]!.defaultPaymentMethodId);
      else
        assert.isNull(
          before.stripeSubscriptions.find((row) => row.id === f.seed.sourceOperationId)!
            .defaultPaymentMethodId,
        );
    }),
  );
}

// @lat: [[stripeSchema#Stripe tables#Customer association]]
// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
it.effect(
  "fences target membership captured before provider reads and refreshes the complete fanout",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const f = yield* paymentObservationFixture(db);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
      f.transport.beforeRead = () =>
        runWithServices(
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
      yield* Effect.gen(function* () {
        const worker = yield* Effect.forkChild(
          preparePaymentDefaultObservation(
            f.options,
            f.defaultInput("evt_membership_old", "subscription"),
          ),
        );
        yield* Deferred.await(entered);
        f.transport.beforeRead = undefined;
        const source = (yield* db.all(
          app.synza_stripe_subscription.where({ id: f.seed.sourceOperationId }),
        ))[0]!;
        const { id: _id, ...aliasData } = source;
        const alias = yield* billingTransaction(db, (tx) =>
          tx.insert(app.synza_stripe_subscription, {
            ...aliasData,
            requestKey: "alias-during-read",
            outcome: "confirmedFailure",
          }),
        );
        const before = yield* billingState(db);
        yield* Deferred.succeed(release, undefined);
        const stale = yield* Fiber.join(worker);
        const rejected = yield* Effect.result(
          billingTransaction(db, (tx) => stale.accept(tx, Effect.void)),
        );
        assert.strictEqual(rejected._tag, "Failure");
        if (rejected._tag === "Failure")
          assert(rejected.failure instanceof PaymentDefaultObservationChanged);
        assert.deepStrictEqual(yield* billingState(db), before);
        assert(before.stripeSubscriptions.every((row) => row.defaultPaymentMethodId === null));

        f.transport.subscription.default_payment_method = "pm_fresh";
        const fresh = yield* preparePaymentDefaultObservation(
          f.options,
          f.defaultInput("evt_membership_fresh", "subscription"),
        );
        yield* billingTransaction(db, (tx) => fresh.accept(tx, Effect.void));
        const after = yield* billingState(db);
        const targets = after.stripeSubscriptions.filter(
          (row) => row.subscriptionId === f.seed.subscriptionId,
        );
        assert.sameMembers(
          targets.map((row) => row.id),
          [f.seed.sourceOperationId, alias.id],
        );
        for (const row of targets) {
          assert.strictEqual(row.defaultPaymentMethodId, "pm_fresh");
          assert.isString(row.paymentDefaultRevision);
          assert.instanceOf(row.syncedAt, Date);
        }
        assert.deepStrictEqual(
          {
            ...after,
            stripeSubscriptions: after.stripeSubscriptions.map((row) => {
              if (row.subscriptionId !== f.seed.subscriptionId) return row;
              const prior = before.stripeSubscriptions.find((value) => value.id === row.id)!;
              return {
                ...row,
                defaultPaymentMethodId: prior.defaultPaymentMethodId,
                paymentDefaultRevision: prior.paymentDefaultRevision,
                syncedAt: prior.syncedAt,
                updatedAt: prior.updatedAt,
              };
            }),
          },
          before,
        );
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    }),
);

// @lat: [[stripeSchema#Stripe tables#Customer association]]
it.effect("captures the Customer default revision before a held provider response", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const f = yield* paymentObservationFixture(db);
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
    f.transport.beforeRead = () =>
      runWithServices(
        Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
      );
    yield* Effect.gen(function* () {
      const worker = yield* Effect.forkChild(
        preparePaymentDefaultObservation(f.options, f.defaultInput("evt_revision_old", "customer")),
      );
      yield* Deferred.await(entered);
      f.transport.beforeRead = undefined;
      f.transport.customer.invoice_settings = { default_payment_method: "pm_competing" };
      const competing = yield* preparePaymentDefaultObservation(
        f.options,
        f.defaultInput("evt_revision_competing", "customer"),
      );
      yield* billingTransaction(db, (tx) => competing.accept(tx, Effect.void));
      const before = yield* billingState(db);
      assert.strictEqual(before.stripeCustomers[0]!.defaultPaymentMethodId, "pm_competing");
      yield* Deferred.succeed(release, undefined);
      const stale = yield* Fiber.join(worker);
      const rejected = yield* Effect.result(
        billingTransaction(db, (tx) => stale.accept(tx, Effect.void)),
      );
      assert.strictEqual(rejected._tag, "Failure");
      if (rejected._tag === "Failure")
        assert(rejected.failure instanceof PaymentDefaultObservationChanged);
      assert.deepStrictEqual(yield* billingState(db), before);
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
  }),
);

// @lat: [[customers#Removal]]
// @lat: [[stripeSchema#Stripe tables#Customer association]]
it.effect(
  "rejects Customer removal during provider reads without restoring a default projection",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const f = yield* paymentObservationFixture(db);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
      f.transport.beforeRead = () =>
        runWithServices(
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
      yield* Effect.gen(function* () {
        const worker = yield* Effect.forkChild(
          preparePaymentDefaultObservation(
            f.options,
            f.defaultInput("evt_removed_during_read", "customer"),
          ),
        );
        yield* Deferred.await(entered);
        yield* billingTransaction(db, (tx) =>
          tx.update(app.synza_customers, f.seed.customerRowId, { removalId: crypto.randomUUID() }),
        );
        const before = yield* billingState(db);
        yield* Deferred.succeed(release, undefined);
        const prepared = yield* Fiber.join(worker);
        const rejected = yield* Effect.result(
          billingTransaction(db, (tx) => prepared.accept(tx, Effect.void)),
        );
        assert.strictEqual(rejected._tag, "Failure");
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.isNull(before.stripeCustomers[0]!.defaultPaymentMethodId);
        assert.isNull(before.stripeCustomers[0]!.paymentDefaultRevision);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    }),
);

// @lat: [[stripeSchema#Stripe tables#Customer association]]
// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
it.effect(
  "rejects wrong Customer and malformed default references without completing receipts",
  () =>
    Effect.gen(function* () {
      for (const resource of ["customer", "subscription"] as const) {
        const db = yield* openWebhookStore();
        const f = yield* paymentObservationFixture(db);
        if (resource === "customer")
          f.transport.customer.invoice_settings = { default_payment_method: { id: "" } };
        else Object.assign(f.transport.subscription, { customer: "cus_other" });
        const claim = yield* receivePaymentClaim(
          db,
          f.defaultInput(`evt_invalid_${resource}`, resource),
        );
        const before = yield* billingState(db);
        assert.strictEqual(
          (yield* Effect.result(consumePaymentDefaultObservation(f.options, claim)))._tag,
          "Failure",
        );
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.strictEqual(before.webhookEvents[0]!.status, "processing");
      }
    }),
);
