import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { makeStripeClient } from "#internal/stripeClient.ts";
import { continuePaidPurchase } from "#subscription/paidPurchase.service.ts";
import { preparePaidPurchase } from "#subscription/paidPurchase.storage.ts";
import { makePurchaseIntegration } from "#subscription/purchase.binding.ts";
import { checkOperationCorrelation } from "#subscription/purchase.storage.ts";
import { readPurchaseOperations } from "#subscription/purchaseReader.storage.ts";
import {
  readPreparedSource,
  stripeDate,
  stripeSeconds,
  type PreparedSourceColumns,
} from "#subscription/subscriptionFacts.ts";

import {
  billingState,
  insertPurchase,
  openWebhookStore,
  readStripePurchase,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { renewalEndsAt } from "../fixtures/invoicePaid.fixture.ts";
import { boundary, scheduledAt, sourceStartsAt } from "../fixtures/scheduledFree.fixture.ts";

it("validates native source groups and exact Stripe seconds without an int32 limit", () => {
  const absent: PreparedSourceColumns = {
    preparedSourceInvoiceId: null,
    preparedSourcePeriodStartsAt: null,
    preparedSourcePeriodEndsAt: null,
    preparedSourceBillingCycleAnchorAt: null,
  };
  assert.isUndefined(readPreparedSource(absent));
  const complete: PreparedSourceColumns = {
    preparedSourceInvoiceId: null,
    preparedSourcePeriodStartsAt: stripeDate(3_000_000_000),
    preparedSourcePeriodEndsAt: stripeDate(3_000_000_100),
    preparedSourceBillingCycleAnchorAt: stripeDate(3_000_000_000),
  };
  assert.strictEqual(readPreparedSource(complete)!.boundary, 3_000_000_100);
  assert.strictEqual(stripeSeconds(stripeDate(3_000_000_000)), 3_000_000_000);
  for (const key of Object.keys(complete) as (keyof PreparedSourceColumns)[]) {
    if (key !== "preparedSourceInvoiceId")
      assert.throws(() => readPreparedSource({ ...complete, [key]: null }));
  }
  for (const invalidDate of [new Date(NaN), new Date(-1000), new Date(1001)]) {
    assert.throws(() =>
      readPreparedSource({ ...complete, preparedSourcePeriodStartsAt: invalidDate }),
    );
  }
  assert.throws(() => readPreparedSource({ ...complete, preparedSourceInvoiceId: "" }));
  assert.throws(() =>
    readPreparedSource({
      ...complete,
      preparedSourcePeriodEndsAt: complete.preparedSourcePeriodStartsAt,
    }),
  );
  assert.throws(() => readPreparedSource({ ...absent, preparedSourceInvoiceId: "in_orphan" }));
  for (const seconds of [-1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER])
    assert.throws(() => stripeDate(seconds));
});

// @lat: [[purchases#Reentry and replay]]
// These tests seed the accepted assignment directly. They exercise preparation,
// not Allowance acceptance, payment verification, or a live provider.
const seedSource = Effect.fnUntraced(function* (db: JazzDb) {
  yield* TestClock.setTime(scheduledAt);
  const now = new Date(sourceStartsAt);
  return yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      const customer = yield* tx.insert(app.synza_customers, {
        customerId: "preparation",
      });
      const source = yield* tx.insert(app.synza_products, {
        planId: "paid",
        version: 1n,
        groupId: "main",
        amountMinor: 2000n,
        currency: "usd",
        billingInterval: "month",
        taxTreatment: "exclusive",
        publishedAt: now,
      });
      const target = yield* tx.insert(app.synza_products, {
        planId: "higher",
        version: 1n,
        groupId: "main",
        amountMinor: 4000n,
        currency: "usd",
        billingInterval: "month",
        taxTreatment: "exclusive",
        publishedAt: now,
      });
      const assignment = yield* tx.insert(app.synza_subscriptions, {
        customerId: customer.id,
        planVersionId: source.id,
        phase: "assigned",
        effectiveAt: now,
        activationSequence: 1n,
        coverageEndsAt: new Date(boundary),
      });
      yield* tx.insert(app.synza_stripe_customer, {
        customerId: customer.id,
        stripeCustomerId: "cus_source",
        accountId: "acct_local",
        livemode: false,
      });
      for (const [version, price] of [
        [source, "price_source"],
        [target, "price_target"],
      ] as const)
        yield* tx.insert(app.synza_stripe_product, {
          planId: version.planId,
          planVersionId: version.id,
          stripeProductId: `prod_${version.planId}`,
          stripePriceId: price,
          mappingVerifiedAt: now,
          publicationScope: "acct_local:false",
        });
      const owner = yield* insertPurchase(
        tx,
        {
          customerId: customer.id,
          planVersionId: source.id,
          requestKey: crypto.randomUUID(),
          outcome: "accepted",
          resultAssignmentId: assignment.id,
          admittedAt: now,
        },
        {
          subscriptionId: "sub_source",
          appliedSubscriptionItemId: "si_source",
          appliedPriceId: "price_source",
          status: "active",
          cancelAtPeriodEnd: false,
        },
      );
      const operation = yield* insertPurchase(
        tx,
        {
          customerId: customer.id,
          planVersionId: target.id,
          requestKey: crypto.randomUUID(),
          outcome: "unresolved",
          sourceAssignmentId: assignment.id,
          admittedAt: new Date(scheduledAt),
        },
        {},
      );
      return {
        operationId: operation.id,
        operationStripeId: operation.stripeId,
        ownerId: owner.id,
        assignmentId: assignment.id,
        sourceVersionId: source.id,
        targetVersionId: target.id,
      };
    }),
  );
});

function sourceTransport(invoiceId = "in_source") {
  const item = {
    id: "si_source",
    quantity: 1,
    price: { id: "price_source" },
    current_period_start: sourceStartsAt / 1000,
    current_period_end: boundary / 1000,
  };
  const subscription = {
    id: "sub_source",
    customer: "cus_source",
    livemode: false,
    status: "active",
    collection_method: "charge_automatically",
    pending_update: null,
    trial_end: null,
    pause_collection: null,
    items: { data: [item], has_more: false },
    latest_invoice: invoiceId,
    billing_cycle_anchor: sourceStartsAt / 1000,
  };
  const line = {
    id: "il_source",
    invoice: invoiceId,
    livemode: false,
    quantity: 1,
    parent: {
      type: "subscription_item_details",
      subscription_item_details: {
        subscription: "sub_source",
        subscription_item: "si_source",
        proration: false,
      },
    },
    pricing: { price_details: { price: "price_source" } },
    period: { start: sourceStartsAt / 1000, end: boundary / 1000 },
  };
  const requests: string[] = [];
  const mutations: string[] = [];
  const lines = [line];
  const httpClient: Stripe.HttpClient = {
    getClientName: () => "prepared-source",
    makeRequest: async (...args) => {
      const path = new URL(args[2], "https://stripe.invalid").pathname;
      requests.push(path);
      if (args[3] !== "GET") {
        mutations.push(path);
        throw new Error("Preparation must not mutate Stripe.");
      }
      const data =
        path === "/v1/account"
          ? { id: "acct_local" }
          : path === "/v1/balance"
            ? { livemode: false }
            : path === "/v1/subscriptions/sub_source"
              ? subscription
              : path === `/v1/invoices/${invoiceId}`
                ? {
                    id: invoiceId,
                    customer: "cus_source",
                    livemode: false,
                    status: "paid",
                    parent: { subscription_details: { subscription: "sub_source" } },
                  }
                : path === `/v1/invoices/${invoiceId}/lines`
                  ? { object: "list", data: lines, has_more: false }
                  : path === "/v1/invoices/in_other"
                    ? {
                        id: "in_other",
                        customer: "cus_source",
                        livemode: false,
                        parent: { subscription_details: { subscription: "sub_source" } },
                      }
                    : path === "/v1/invoices/in_other/lines"
                      ? { object: "list", data: [], has_more: false }
                      : undefined;
      if (!data) throw new Error(`Unexpected provider read: ${path}`);
      const snapshot = structuredClone(data);
      return {
        getStatusCode: () => 200,
        getHeaders: () => ({}),
        getRawResponse: () => snapshot,
        toJSON: async () => snapshot,
        toStream: () => {
          throw new Error("Unexpected stream.");
        },
      };
    },
  };
  return { httpClient, item, line, lines, subscription, requests, mutations };
}

describe("paid source preparation", () => {
  it.effect("does not let an old resume clear newer future intent", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedSource(db);
      const transport = sourceTransport();
      Object.assign(transport.subscription, {
        schedule: null,
        cancel_at_period_end: true,
        cancel_at: boundary / 1000,
      });
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_purchases, seed.operationId, {
            planVersionId: seed.sourceVersionId,
          });
          yield* updateStripePurchase(tx, seed.operationId, {
            clearancePhase: "cancellationCleared",
          });
          const future = yield* tx.insert(app.synza_subscriptions, {
            customerId: (yield* tx.all(
              app.synza_subscriptions.where({ id: seed.assignmentId }),
            ))[0]!.customerId,
            planVersionId: seed.targetVersionId,
            phase: "scheduled",
            sourceAssignmentId: seed.assignmentId,
            scheduledFor: new Date(boundary),
          });
          yield* insertPurchase(
            tx,
            {
              customerId: future.customerId,
              planVersionId: seed.targetVersionId,
              requestKey: crypto.randomUUID(),
              outcome: "scheduled",
              sourceAssignmentId: seed.assignmentId,
              resultAssignmentId: future.id,
              admittedAt: new Date(scheduledAt + 1000),
            },
            {},
          );
        }),
      );
      const before = yield* billingState(db);
      yield* Effect.flip(
        continuePaidPurchase(
          { db, tables: app, apiKey: "local", stripeConfig: { httpClient: transport.httpClient } },
          seed.operationId,
          {
            successUrl: "https://example.test/success",
            cancelUrl: "https://example.test/cancel",
            approvedReturnOrigins: ["https://example.test"],
          },
        ),
      );
      const after = yield* billingState(db);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
      assert.deepStrictEqual(after.purchases, before.purchases);
      assert.deepStrictEqual(after.stripePurchaseExtensions, before.stripePurchaseExtensions);
      assert.lengthOf(transport.mutations, 0);
    }),
  );

  it.effect("resumes across renewal without freezing periods or extending paid coverage", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedSource(db);
      const transport = sourceTransport();
      Object.assign(transport.subscription, {
        schedule: null,
        cancel_at_period_end: false,
        cancel_at: null,
      });
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_purchases, seed.operationId, {
            planVersionId: seed.sourceVersionId,
          });
          yield* updateStripePurchase(tx, seed.operationId, {
            clearancePhase: "cancellationCleared",
          });
        }),
      );
      const stripe = yield* makeStripeClient("local", { httpClient: transport.httpClient });
      yield* preparePaidPurchase({ db, tables: app }, stripe, seed.operationId);
      transport.item.current_period_start = boundary / 1000;
      transport.item.current_period_end = renewalEndsAt / 1000;
      const before = yield* billingState(db);
      const result = yield* continuePaidPurchase(
        { db, tables: app, apiKey: "local", stripeConfig: { httpClient: transport.httpClient } },
        seed.operationId,
        {
          successUrl: "https://example.test/success",
          cancelUrl: "https://example.test/cancel",
          approvedReturnOrigins: ["https://example.test"],
        },
      );
      assert.strictEqual(result.result.status, "accepted");
      const after = yield* billingState(db);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
      assert.isNull(operation.preparedSourcePeriodStartsAt);
      assert.isNull(operation.preparedSourcePeriodEndsAt);
      assert.isNull(operation.preparedSourceBillingCycleAnchorAt);
      assert.isNull(operation.currentPeriodEndAt);
      assert.deepStrictEqual(
        after.stripeSubscriptions.find((row) => row.id === seed.ownerId)!.currentPeriodEndAt,
        new Date(renewalEndsAt),
      );
      assert.lengthOf(transport.mutations, 0);
    }),
  );

  // @lat: [[storage#Purchase admission]], [[purchases#Identity and captured intent]]
  it.effect("admits an unprepared paid source without provider work or state changes", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedSource(db);
      const transport = sourceTransport();
      const integration = makePurchaseIntegration({
        db,
        tables: app,
        apiKey: "local",
        stripeConfig: { httpClient: transport.httpClient },
      });
      const before = yield* billingState(db);
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          const [operation] = yield* readPurchaseOperations(tx, app, { id: seed.operationId });
          yield* checkOperationCorrelation(operation!);
          yield* integration.assertExecutable(tx, operation!);
        }),
      );
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.lengthOf(transport.requests, 0);
      assert.lengthOf(transport.mutations, 0);
    }),
  );

  it.effect.each(["partial", "conflicting creator"] as const)(
    "refuses admission for a %s prepared source without provider work or state changes",
    (scenario) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedSource(db);
        const transport = sourceTransport();
        if (scenario === "conflicting creator") {
          const stripe = yield* makeStripeClient("local", { httpClient: transport.httpClient });
          yield* preparePaidPurchase({ db, tables: app }, stripe, seed.operationId);
          yield* db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              const [owner] = yield* readPurchaseOperations(tx, app, { id: seed.ownerId });
              yield* insertPurchase(
                tx,
                {
                  customerId: owner!.customerId,
                  planVersionId: seed.sourceVersionId,
                  requestKey: crypto.randomUUID(),
                  outcome: "accepted",
                  resultAssignmentId: seed.assignmentId,
                  admittedAt: new Date(scheduledAt),
                },
                {
                  subscriptionId: "sub_source",
                  appliedSubscriptionItemId: "si_changed",
                  appliedPriceId: "price_source",
                },
              );
            }),
          );
        } else {
          yield* db.serializableTransaction((tx) =>
            updateStripePurchase(tx, seed.operationId, {
              preparedSourcePeriodStartsAt: new Date(sourceStartsAt),
            }),
          );
        }
        transport.requests.length = 0;
        const integration = makePurchaseIntegration({
          db,
          tables: app,
          apiKey: "local",
          stripeConfig: { httpClient: transport.httpClient },
        });
        const before = yield* billingState(db);
        const error = yield* Effect.flip(
          db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              const [operation] = yield* readPurchaseOperations(tx, app, { id: seed.operationId });
              yield* checkOperationCorrelation(operation!);
              yield* integration.assertExecutable(tx, operation!);
            }),
          ),
        );
        assert("code" in error);
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.lengthOf(transport.requests, 0);
        assert.lengthOf(transport.mutations, 0);
      }),
  );

  it.effect.each(["missing", "ambiguous"] as const)(
    "blocks %s source invoice attribution before freezing or cleanup",
    (scenario) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedSource(db);
        const transport = sourceTransport();
        if (scenario === "missing") transport.lines.length = 0;
        else transport.lines.push({ ...transport.line, id: "il_duplicate" });
        const stripe = yield* makeStripeClient("local", { httpClient: transport.httpClient });
        const before = yield* billingState(db);
        const error = yield* Effect.flip(
          preparePaidPurchase({ db, tables: app }, stripe, seed.operationId),
        );
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.lengthOf(transport.mutations, 0);
      }),
  );

  it.effect.each(["resume", "schedule"] as const)(
    "does not require a source invoice for %s preparation",
    (kind) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedSource(db);
        const transport = sourceTransport();
        yield* db.serializableTransaction((tx) =>
          kind === "resume"
            ? tx.update(app.synza_purchases, seed.operationId, {
                planVersionId: seed.sourceVersionId,
              })
            : tx.update(app.synza_products, seed.targetVersionId, { amountMinor: 1000n }),
        );
        const stripe = yield* makeStripeClient("local", { httpClient: transport.httpClient });
        const result = yield* preparePaidPurchase({ db, tables: app }, stripe, seed.operationId);
        assert.strictEqual(result.kind, kind);
        assert.isUndefined(result.fact.invoiceId);
        assert.isFalse(transport.requests.some((path) => path.startsWith("/v1/invoices")));
        assert.lengthOf(transport.mutations, 0);
      }),
  );

  it.effect("freezes before cleanup and does not retarget after renewal", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedSource(db);
      const transport = sourceTransport();
      const stripe = yield* makeStripeClient("local", { httpClient: transport.httpClient });
      const first = yield* preparePaidPurchase({ db, tables: app }, stripe, seed.operationId);
      assert.strictEqual(first.fact.boundary, boundary / 1000);
      transport.item.current_period_end = renewalEndsAt / 1000;
      const reads = transport.requests.length;
      const again = yield* preparePaidPurchase({ db, tables: app }, stripe, seed.operationId);
      assert.deepStrictEqual(again.fact, first.fact);
      assert.strictEqual(transport.requests.length, reads);
      assert.lengthOf(transport.mutations, 0);
    }),
  );

  it.effect("can bind a renewed period when initial preparation was delayed", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedSource(db);
      const transport = sourceTransport();
      transport.item.current_period_start = boundary / 1000;
      transport.item.current_period_end = renewalEndsAt / 1000;
      transport.line.period = { start: boundary / 1000, end: renewalEndsAt / 1000 };
      yield* TestClock.setTime(boundary);
      const stripe = yield* makeStripeClient("local", { httpClient: transport.httpClient });
      const result = yield* preparePaidPurchase({ db, tables: app }, stripe, seed.operationId);
      assert.strictEqual(result.fact.periodStartsAt, boundary / 1000);
      assert.strictEqual(result.fact.boundary, renewalEndsAt / 1000);
      assert.lengthOf(transport.mutations, 0);
    }),
  );

  it.effect("converges competing preparers on one immutable source", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedSource(db);
      const transport = sourceTransport();
      const stripe = yield* makeStripeClient("local", { httpClient: transport.httpClient });
      const renewed = sourceTransport("in_renewal");
      renewed.item.current_period_start = boundary / 1000;
      renewed.item.current_period_end = renewalEndsAt / 1000;
      renewed.line.period = { start: boundary / 1000, end: renewalEndsAt / 1000 };
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const run = Effect.runPromiseWith(yield* Effect.context());
      const heldClient: Stripe.HttpClient = {
        ...renewed.httpClient,
        makeRequest: async (...args) => {
          const response = await renewed.httpClient.makeRequest(...args);
          if (
            new URL(args[2], "https://stripe.invalid").pathname === "/v1/subscriptions/sub_source"
          ) {
            await run(Deferred.succeed(entered, undefined));
            await run(Deferred.await(release));
          }
          return response;
        },
      };
      const renewedStripe = yield* makeStripeClient("local", { httpClient: heldClient });
      yield* Effect.gen(function* () {
        const competing = yield* preparePaidPurchase(
          { db, tables: app },
          renewedStripe,
          seed.operationId,
        ).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const first = yield* preparePaidPurchase({ db, tables: app }, stripe, seed.operationId);
        assert.strictEqual(first.fact.invoiceId, "in_source");
        assert.strictEqual(first.fact.boundary, boundary / 1000);
        yield* Deferred.succeed(release, undefined);
        const second = yield* Fiber.join(competing);
        assert.deepStrictEqual(second.fact, first.fact);
        const retained = yield* db.serializableTransaction((tx) =>
          readStripePurchase(tx, seed.operationId),
        );
        assert.strictEqual(retained.preparedSourceInvoiceId, first.fact.invoiceId);
        assert.deepStrictEqual(
          retained.preparedSourcePeriodStartsAt,
          new Date(first.fact.periodStartsAt! * 1000),
        );
        assert.deepStrictEqual(
          retained.preparedSourcePeriodEndsAt,
          new Date(first.fact.boundary! * 1000),
        );
        assert.deepStrictEqual(
          retained.preparedSourceBillingCycleAnchorAt,
          new Date(first.fact.billingCycleAnchor! * 1000),
        );
        assert.isFalse("preparedSource" in retained);
        assert.lengthOf(transport.mutations, 0);
        assert.lengthOf(renewed.mutations, 0);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    }),
  );

  it.effect("binds the prior upgrade invoice when latest_invoice is unrelated", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedSource(db);
      const transport = sourceTransport();
      transport.subscription.latest_invoice = "in_other";
      transport.line.parent.subscription_item_details.proration = true;
      transport.line.period.start = scheduledAt / 1000;
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          const [owner] = yield* tx.all(app.synza_purchases.where({ id: seed.ownerId }));
          const priorVersion = yield* tx.insert(app.synza_products, {
            planId: "lower",
            version: 1n,
            groupId: "main",
            amountMinor: 1000n,
            currency: "usd",
            billingInterval: "month",
            taxTreatment: "exclusive",
            publishedAt: new Date(sourceStartsAt - 86_400_000),
          });
          const prior = yield* tx.insert(app.synza_subscriptions, {
            customerId: owner!.customerId,
            planVersionId: priorVersion.id,
            phase: "ended",
            activationSequence: 1n,
            effectiveAt: new Date(sourceStartsAt - 86_400_000),
            endedAt: new Date(sourceStartsAt),
            endSequence: 2n,
            coverageEndsAt: new Date(boundary),
          });
          yield* insertPurchase(
            tx,
            {
              customerId: owner!.customerId,
              requestKey: crypto.randomUUID(),
              planVersionId: priorVersion.id,
              outcome: "accepted",
              resultAssignmentId: prior.id,
              admittedAt: new Date(sourceStartsAt - 86_400_000),
            },
            {
              subscriptionId: transport.subscription.id,
              appliedSubscriptionItemId: transport.item.id,
              appliedPriceId: "price_lower",
            },
          );
          yield* tx.update(app.synza_purchases, seed.ownerId, {
            sourceAssignmentId: prior.id,
          });
          yield* tx.update(app.synza_subscriptions, seed.assignmentId, {
            activationSequence: 2n,
          });
          yield* tx.update(app.synza_customers, owner!.customerId, {
            billingSequence: 2n,
          });
          yield* updateStripePurchase(tx, seed.ownerId, {
            upgradeRequestId: crypto.randomUUID(),
            upgradeInvoiceId: "in_source",
          });
        }),
      );
      const stripe = yield* makeStripeClient("local", { httpClient: transport.httpClient });
      const result = yield* preparePaidPurchase({ db, tables: app }, stripe, seed.operationId);
      assert.strictEqual(result.fact.invoiceId, "in_source");
      assert.strictEqual(result.fact.periodStartsAt, sourceStartsAt / 1000);
      assert.strictEqual(result.fact.operationId, seed.ownerId);
      assert.isFalse(transport.requests.includes("/v1/invoices"));
      assert.lengthOf(transport.mutations, 0);
    }),
  );

  it.effect("does not permit cleanup when the source freeze fails", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedSource(db);
      const transport = sourceTransport();
      let injected = false;
      const failing: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              update: Effect.fnUntraced(function* (table, id, data, options) {
                if (id === seed.operationStripeId && "preparedSourceInvoiceId" in data) {
                  injected = true;
                  return yield* new JazzError({ operation: "update", cause: "Freeze rejected." });
                }
                yield* tx.update(table, id, data, options);
              }),
            }),
          ),
      };
      const before = yield* billingState(db);
      yield* Effect.flip(
        continuePaidPurchase(
          {
            db: failing,
            tables: app,
            apiKey: "local",
            stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
          },
          seed.operationId,
          {
            successUrl: "https://example.test/success",
            cancelUrl: "https://example.test/cancel",
            approvedReturnOrigins: ["https://example.test"],
          },
        ),
      );
      assert.isTrue(injected);
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.lengthOf(transport.mutations, 0);
    }),
  );
});
