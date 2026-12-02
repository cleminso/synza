import { assert, describe, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";

import { billingTransaction, check } from "synza/effect";

import { consumeCheckoutCompleted } from "#checkout/consumeCompletedNotification.ts";
import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { consumeSubscriptionUpdate } from "#subscription/consumeLifecycleNotification.ts";
import { subscribe } from "#subscription/subscribe.command.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import {
  billingState,
  openWebhookStore,
  startStripeBilling,
  deletePurchase,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
import { makeCheckoutCompletedTransport } from "../fixtures/checkoutCompleted.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { renewalEndsAt } from "../fixtures/invoicePaid.fixture.ts";
import { boundary, scheduledAt } from "../fixtures/scheduledFree.fixture.ts";
import { seedUpgradePurchase, makeUpgradeTransport } from "../fixtures/upgradePurchase.fixture.ts";

const checkoutRoute = "/v1/checkout/sessions";

const seedCrossCurrency = Effect.fnUntraced(function* (db: JazzDb) {
  const seed = yield* seedUpgradePurchase(db);
  yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      // Remove only this fixture's unrelated scheduled Free selection.
      yield* deletePurchase(tx, seed.futureOperationId);
      yield* tx.delete(app.synza_subscriptions, seed.targetAssignmentId);
      yield* tx.update(app.synza_products, seed.targetVersionId, { currency: "eur" });
      const associations = yield* tx.all(
        app.synza_stripe_customer.where({ customerId: seed.customerRowId }),
      );
      yield* tx.update(app.synza_stripe_customer, associations[0]!.id, {
        stripeCustomerId: "cus_checkout",
      });
    }),
  );
  return { ...seed, stripeCustomerId: "cus_checkout" as const };
});

const readStripeOperation = Effect.fnUntraced(function* (db: JazzDb, operationId: string) {
  const operation = (yield* billingState(db)).stripeSubscriptions.find(
    (row) => row.id === operationId,
  );
  assert.isDefined(operation);
  return operation!;
});

function makeTransport(seed: Effect.Success<ReturnType<typeof seedCrossCurrency>>) {
  const source = makeUpgradeTransport(seed);
  source.subscription.cancel_at_period_end = false;
  source.subscription.cancel_at = null;
  source.subscription.schedule = null;
  const requestId = crypto.randomUUID();
  const metadata = {
    synza_operation_id: seed.operationId,
    synza_plan_version_id: seed.targetVersionId,
    synza_request_id: requestId,
    synza_product_id: "prod_higher",
  };
  const target = makeCheckoutCompletedTransport({
    operationId: seed.operationId,
    stripeCustomerId: seed.stripeCustomerId,
    history: {
      ...seed,
      paidVersionId: seed.targetVersionId,
      stripePriceId: "price_higher",
      stripeProductId: "prod_higher",
    },
    subscriptionId: "sub_checkout",
    checkoutSessionId: "cs_checkout",
    metadata,
    request: {
      parameters: {
        success_url: "https://example.test/success",
        cancel_url: "https://example.test/cancel",
      },
    },
  });
  const settlement = target.settlement;
  for (const value of [
    target.session,
    settlement.subscription,
    settlement.invoice,
    settlement.line,
    settlement.payment,
    target.item.price,
  ])
    value.currency = "eur";
  target.item.price.unit_amount = 4000;
  target.item.price.unit_amount_decimal = "4000";
  settlement.invoice.total = 4000;
  settlement.invoice.amount_paid = 4000;
  settlement.invoice.amount_due = 4000;
  settlement.line.amount = 4000;
  settlement.line.pricing.unit_amount_decimal = "4000";
  settlement.payment.amount_paid = 4000;
  settlement.payment.amount_requested = 4000;
  const startsAt = scheduledAt / 1000;
  target.item.current_period_start = startsAt;
  settlement.line.period.start = startsAt;
  settlement.invoice.period_start = startsAt;
  settlement.invoice.created = startsAt;
  settlement.invoice.status_transitions.finalized_at = startsAt;
  Object.assign(target.session, {
    status: "open",
    payment_status: "unpaid",
    subscription: null,
    invoice: null,
    url: "https://checkout.stripe.com/c/pay/cs_target",
    expires_at: boundary / 1000,
  });
  const requests: Array<{ method: string; path: string; body: string; key: string | undefined }> =
    [];
  const response = (value: unknown, status = 200) => {
    const snapshot = structuredClone(value);
    return {
      getStatusCode: () => status,
      getHeaders: (): Record<string, string> =>
        status === 200 ? {} : { "stripe-should-retry": "false" },
      getRawResponse: () => snapshot,
      toJSON: async () => snapshot,
      toStream: () => {
        throw new Error("Unexpected stream.");
      },
    };
  };
  const transport = {
    source,
    target,
    requests,
    unknownCancellation: false,
    beforeCancellation: undefined as (() => Promise<void>) | undefined,
    paid() {
      Object.assign(target.session, {
        status: "complete",
        payment_status: "paid",
        subscription: "sub_checkout",
        invoice: settlement.invoice.id,
        url: null,
      });
    },
    httpClient: {
      getClientName: () => "cross-currency",
      makeRequest: async (...args) => {
        const [, , path, method, headers, body] = args;
        requests.push({
          method,
          path,
          body,
          key:
            typeof headers["Idempotency-Key"] === "string" ? headers["Idempotency-Key"] : undefined,
        });
        const url = new URL(path, "https://stripe.invalid");
        if (method === "POST" && url.pathname === checkoutRoute) {
          const params = new URLSearchParams(body);
          assert.strictEqual(params.get("currency"), "eur");
          assert.strictEqual(params.get("line_items[0][price]"), "price_higher");
          assert.strictEqual(params.get("line_items[0][quantity]"), "1");
          assert.strictEqual(params.get("metadata[synza_plan_version_id]"), seed.targetVersionId);
          const metadata = Object.fromEntries(
            [...params]
              .filter(([key]) => key.startsWith("metadata["))
              .map(([key, value]) => [key.slice(9, -1), value]),
          );
          assert.strictEqual(metadata.synza_operation_id, params.get("client_reference_id"));
          assert.strictEqual(metadata.synza_request_id, headers["Idempotency-Key"]);
          assert.strictEqual(metadata.synza_product_id, "prod_higher");
          const subscriptionMetadata = Object.fromEntries(
            [...params]
              .filter(([key]) => key.startsWith("subscription_data[metadata]["))
              .map(([key, value]) => [key.slice("subscription_data[metadata][".length, -1), value]),
          );
          assert.deepStrictEqual(subscriptionMetadata, metadata);
          Object.assign(target.session.metadata, metadata);
          target.session.client_reference_id = params.get("client_reference_id")!;
          Object.assign(settlement.subscription.metadata, subscriptionMetadata);
          Object.assign(
            settlement.invoice.parent.subscription_details.metadata,
            subscriptionMetadata,
          );
          return response(target.session);
        }
        if (url.pathname === `/v1/subscriptions/${seed.subscriptionId}`) {
          if (method === "POST") {
            await transport.beforeCancellation?.();
            // Recovery needs an unknown outcome, not SDK backoff in every case.
            if (transport.unknownCancellation)
              return response(
                {
                  error: { type: "api_error", message: "Cancellation unavailable." },
                },
                503,
              );
            const params = new URLSearchParams(body);
            assert.strictEqual(params.get("cancel_at_period_end"), "true");
            for (const [key, value] of params) {
              if (key.startsWith("metadata["))
                source.subscription.metadata[key.slice(9, -1)] = value;
            }
            source.subscription.cancel_at_period_end = true;
            source.subscription.cancel_at = boundary / 1000;
          }
          return response(source.subscription);
        }
        if (
          url.pathname === "/v1/subscription_items" &&
          url.searchParams.get("subscription") === seed.subscriptionId
        ) {
          return response({
            object: "list",
            data: source.subscription.items.data,
            has_more: false,
          });
        }
        return target.httpClient.makeRequest(...args);
      },
    } satisfies Stripe.HttpClient,
  };
  return transport;
}

const inputFor = (seed: Effect.Success<ReturnType<typeof seedCrossCurrency>>) => ({
  customerId: seed.customerId,
  planId: "higher",
  requestKey: seed.requestKey,
  successUrl: "https://example.test/success",
  cancelUrl: "https://example.test/cancel",
});
const optionsFor = (db: JazzDb, transport: ReturnType<typeof makeTransport>) => ({
  db,
  tables: app,
  apiKey: "unused-local-key",
  approvedReturnOrigins: ["https://example.test"],
  stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
});
const completion = (
  seed: Effect.Success<ReturnType<typeof seedCrossCurrency>>,
  requestId: string,
) =>
  ({
    kind: "checkoutCompleted" as const,
    eventId: "evt_cross_paid",
    type: "checkout.session.completed" as const,
    apiVersion: stripeApiVersion,
    accountId: "acct_local",
    livemode: false,
    stripeCustomerId: seed.stripeCustomerId,
    operationId: seed.operationId,
    planVersionId: seed.targetVersionId,
    subscriptionId: "sub_checkout",
    checkoutSessionId: "cs_checkout",
    metadataRequestId: requestId,
  }) as const;
const lifecycleInput = (
  seed: Effect.Success<ReturnType<typeof seedCrossCurrency>>,
  eventId: string,
) => ({
  kind: "lifecycle" as const,
  eventId,
  type: "customer.subscription.updated" as const,
  apiVersion: stripeApiVersion as typeof stripeApiVersion,
  accountId: "acct_local",
  livemode: false,
  stripeCustomerId: seed.stripeCustomerId,
  operationId: seed.operationId,
  planVersionId: seed.targetVersionId,
  subscriptionId: seed.subscriptionId,
});
const admit = Effect.fnUntraced(function* (
  db: JazzDb,
  input: Parameters<typeof receiveWebhookEvent>[1],
) {
  const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
  const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
  assert.isNotNull(claim);
  return claim!;
});

// @lat: [[subscriptions#Cross-currency replacement]]
// Real Jazz storage and existing Stripe HTTP doubles; no live provider calls.
describe("cross-currency Checkout", () => {
  it.effect(
    "automatically completes a signed payment webhook after the Checkout result checkpoint was lost",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCrossCurrency(db);
        const transport = makeTransport(seed);
        let lostCheckpoint = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, updateOptions) {
                  yield* tx.update(table, id, data, updateOptions);
                  const [extension] = yield* tx.all(
                    app.synza_stripe_subscription.where({ purchaseId: seed.operationId }),
                  );
                  if (
                    !lostCheckpoint &&
                    Object.is(table, app.synza_stripe_subscription) &&
                    id === extension?.id &&
                    "checkoutSessionId" in data
                  ) {
                    lostCheckpoint = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: new Error("Lost Checkout result checkpoint."),
                    });
                  }
                }),
              }),
            ),
        };
        const signingSecret = "whsec_cross_currency_runtime";
        const runtime = yield* startStripeBilling({
          ...optionsFor(failing, transport),
          signingSecret,
          returnUrlBase: "https://example.test",
        });
        const result = yield* Effect.result(runtime.effects.subscribe(inputFor(seed)));
        assert.strictEqual(result._tag, "Failure");
        assert.isTrue(lostCheckpoint);
        const retained = yield* readStripeOperation(db, seed.operationId);
        const checkout = retained.action!;
        assert.isUndefined(checkout.observedResourceId);
        assert.isNotNull(checkout.senderRevision);
        assert.isNull(retained.checkoutSessionId);
        transport.paid();
        const eventId = "evt_cross_currency_signed";
        const payload = JSON.stringify({
          id: eventId,
          object: "event",
          type: "checkout.session.completed",
          api_version: stripeApiVersion,
          livemode: false,
          data: { object: transport.target.session },
        });
        const response = yield* runtime.effects.handler(
          new Request("https://example.test/synza/webhook", {
            method: "POST",
            headers: {
              "stripe-signature": Stripe.webhooks.generateTestHeaderString({
                payload,
                secret: signingSecret,
              }),
            },
            body: payload,
          }),
        );
        assert.strictEqual(response.status, 200);
        yield* TestClock.adjust("1 second");
        yield* Stream.runHead(
          db
            .stream(app.synza_stripe_webhook_event.where({ eventId }))
            .pipe(Stream.filter((rows) => rows[0]?.status === "processed")),
        );
        const after = yield* billingState(db);
        const accepted = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(accepted.outcome, "accepted");
        assert.strictEqual(accepted.checkoutSessionId, "cs_checkout");
        assert.strictEqual(accepted.subscriptionId, "sub_checkout");
        assert.strictEqual(
          after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.phase,
          "ended",
        );
        assert.strictEqual(
          after.subscriptions.find((row) => row.id === accepted.resultAssignmentId)!.phase,
          "assigned",
        );
        assert.strictEqual(after.webhookEvents[0]!.status, "processed");
        const mutations = transport.requests.filter((request) => request.method !== "GET");
        assert.lengthOf(mutations, 2);
        assert.strictEqual(mutations[0]!.key, checkout.requestId);
        assert.strictEqual(mutations[1]!.path, `/v1/subscriptions/${seed.subscriptionId}`);
      }),
  );

  it.effect(
    "admits once and payment notification cancels the original source and activates without host reentry",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCrossCurrency(db);
        yield* db.serializableTransaction((tx) => deletePurchase(tx, seed.operationId));
        const transport = makeTransport(seed);
        const options = optionsFor(db, transport);
        const before = yield* billingState(db);
        assert.strictEqual(
          (yield* subscribe(options, inputFor(seed))).status,
          "interaction_required",
        );
        const operation = (yield* billingState(db)).stripeSubscriptions.find(
          (row) => row.requestKey === seed.requestKey,
        )!;
        assert.notStrictEqual(operation.id, seed.operationId);
        assert.strictEqual(operation.sourceAssignmentId, seed.sourceAssignmentId);
        assert.strictEqual(operation.sourceSubscriptionId, seed.subscriptionId);
        assert.strictEqual(
          (yield* subscribe(options, inputFor(seed))).status,
          "interaction_required",
        );
        const reentered = yield* db.all(
          app.synza_purchases.where({
            customerId: seed.customerRowId,
            requestKey: seed.requestKey,
          }),
        );
        assert.deepStrictEqual(
          reentered.map((row) => row.id),
          [operation.id],
        );
        assert.lengthOf(
          transport.requests.filter((request) => request.method !== "GET"),
          1,
        );
        assert.strictEqual(transport.target.session.client_reference_id, operation.id);
        assert.strictEqual(transport.target.session.metadata.synza_operation_id, operation.id);
        const checkout = (yield* readStripeOperation(db, operation.id)).action!;
        transport.paid();
        const claim = yield* admit(
          db,
          completion({ ...seed, operationId: operation.id }, checkout.requestId),
        );
        assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, claim), { changed: true });
        const after = yield* billingState(db);
        const accepted = after.stripeSubscriptions.find((row) => row.id === operation.id)!;
        assert.strictEqual(accepted.outcome, "accepted");
        assert.strictEqual(accepted.checkoutSessionId, "cs_checkout");
        assert.strictEqual(accepted.subscriptionId, "sub_checkout");
        assert.strictEqual(
          after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.phase,
          "ended",
        );
        const target = after.subscriptions.find((row) => row.id === accepted.resultAssignmentId)!;
        assert.strictEqual(target.phase, "assigned");
        assert.strictEqual(target.planVersionId, seed.targetVersionId);
        assert.lengthOf(
          after.entitlements.filter((row) => row.subscriptionId === target.id),
          2,
        );
        const features = new Map(after.features.map((row) => [row.id, row.featureId]));
        for (const [featureId, remaining] of [
          ["fresh", 20n],
          ["continued", 17n],
        ] as const) {
          const prior = before.entitlements.find(
            (row) =>
              row.subscriptionId === seed.sourceAssignmentId &&
              features.get(row.featureId) === featureId,
          )!;
          const current = after.entitlements.find(
            (row) => row.subscriptionId === target.id && features.get(row.featureId) === featureId,
          )!;
          assert.strictEqual(prior.baseConsumed, 3n);
          assert.strictEqual(
            after.productFeatures.find((row) => row.id === current.productFeatureId)!.limit,
            20n,
          );
          assert.deepStrictEqual(
            yield* check(db, app, { customerId: seed.customerId, featureId, required: 1 }),
            { allowed: true, balance: { remaining } },
          );
          if (featureId === "continued") {
            assert.strictEqual(current.periodId, prior.periodId);
            assert.deepStrictEqual(current.anchorAt, prior.anchorAt);
            assert.strictEqual(current.baseConsumed, 3n);
          } else {
            assert.notStrictEqual(current.periodId, prior.periodId);
            assert.strictEqual(current.baseConsumed, 0n);
          }
        }
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        assert.strictEqual(after.webhookEvents[0]!.status, "processed");
        const mutations = transport.requests.filter((request) => request.method !== "GET");
        assert.lengthOf(mutations, 2);
        assert.strictEqual(mutations[0]!.key, checkout.requestId);
        const count = transport.requests.length;
        assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
        assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, claim), { changed: false });
        assert.strictEqual(transport.requests.length, count);
        assert.deepStrictEqual(yield* billingState(db), after);
      }),
  );

  it.effect(
    "keeps unknown cancellation pending and retries the same retained cancellation and Checkout",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCrossCurrency(db);
        const transport = makeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.paid();
        transport.unknownCancellation = true;
        const before = yield* billingState(db);
        assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "pending");
        const pending = yield* billingState(db);
        assert.deepStrictEqual(pending.subscriptions, before.subscriptions);
        assert.deepStrictEqual(pending.entitlements, before.entitlements);
        const operation = pending.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(operation.outcome, "unresolved");
        const cancel = operation.action!;
        assert.strictEqual(cancel.step, "cancelAtPeriodEnd");
        transport.unknownCancellation = false;
        assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
        const mutations = transport.requests.filter((request) => request.method !== "GET");
        assert.lengthOf(
          mutations.filter((request) => request.path === checkoutRoute),
          1,
        );
        const cancellations = mutations.filter((request) => request.path !== checkoutRoute);
        assert.isAtLeast(cancellations.length, 2);
        assert(cancellations.every((request) => request.key === cancel.requestId));
        assert(cancellations.every((request) => request.body === cancellations[0]!.body));
      }),
  );

  it.effect.each(["scheduled", "ended", "renewed"] as const)(
    "correlates its own %s source cancellation and recovers activation without a new purchase",
    (phase) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCrossCurrency(db);
        const transport = makeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.paid();
        const operation = yield* readStripeOperation(db, seed.operationId);
        const checkout = operation.action!;
        const claim = yield* admit(db, completion(seed, checkout.requestId));
        const beforeFailure = yield* billingState(db);
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                insert: Effect.fnUntraced(function* (table, data, insertOptions) {
                  if (Object.is(table, app.synza_stripe_invoice))
                    return yield* new JazzError({
                      operation: "insert",
                      cause: new Error("Injected invoice failure."),
                    });
                  return yield* tx.insert(table, data, insertOptions);
                }),
              }),
            ),
        };
        assert.strictEqual(
          (yield* Effect.flip(consumeCheckoutCompleted({ ...options, db: failing }, claim))).code,
          "SERVICE_UNAVAILABLE",
        );
        const pending = yield* billingState(db);
        assert.deepStrictEqual(pending.subscriptions, beforeFailure.subscriptions);
        assert.deepStrictEqual(pending.entitlements, beforeFailure.entitlements);
        assert.deepStrictEqual(pending.stripeInvoices, beforeFailure.stripeInvoices);
        assert.deepStrictEqual(pending.webhookEvents, beforeFailure.webhookEvents);
        const retained = pending.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(retained.outcome, "unresolved");
        assert.strictEqual(retained.sourceAssignmentId, seed.sourceAssignmentId);
        assert.strictEqual(retained.sourceSubscriptionId, seed.subscriptionId);
        const cancellation = {
          requestId: retained.sourceCancellationRequestId!,
          route: `/v1/subscriptions/${seed.subscriptionId}`,
          accountId: retained.accountId,
          livemode: retained.livemode,
        };
        assert.isString(cancellation.requestId);
        assert.isNull(retained.pendingRequestId);
        const sentCancellation = transport.requests.find(
          (request) => request.method === "POST" && request.path === cancellation.route,
        )!;
        assert.strictEqual(sentCancellation.key, cancellation.requestId);
        const sentParameters = new URLSearchParams(sentCancellation.body);
        assert.strictEqual(sentParameters.get("cancel_at_period_end"), "true");
        assert.strictEqual(
          sentParameters.get("metadata[synza_request_id]"),
          cancellation.requestId,
        );
        if (phase !== "scheduled") {
          yield* TestClock.setTime(phase === "renewed" ? renewalEndsAt : boundary);
          Object.assign(transport.source.subscription, {
            status: "canceled",
            ended_at: boundary / 1000,
            canceled_at: scheduledAt / 1000,
            cancellation_details: { reason: "cancellation_requested" },
          });
          if (phase === "renewed") {
            const settlement = transport.target.settlement;
            const endsAt = renewalEndsAt + (renewalEndsAt - boundary);
            settlement.invoice.id = "in_target_renewal";
            settlement.invoice.billing_reason = "subscription_cycle";
            settlement.invoice.created = renewalEndsAt / 1000;
            settlement.invoice.status_transitions.finalized_at = renewalEndsAt / 1000;
            settlement.invoice.period_start = renewalEndsAt / 1000;
            settlement.invoice.period_end = endsAt / 1000;
            settlement.line.invoice = settlement.invoice.id;
            settlement.line.period = { start: renewalEndsAt / 1000, end: endsAt / 1000 };
            settlement.payment.invoice = settlement.invoice.id;
            Object.assign(settlement.subscription, { latest_invoice: settlement.invoice.id });
            transport.target.item.current_period_start = renewalEndsAt / 1000;
            transport.target.item.current_period_end = endsAt / 1000;
          }
        }
        const lifecycle = yield* admit(db, lifecycleInput(seed, "evt_source_cancel"));
        yield* consumeSubscriptionUpdate(options, lifecycle);
        const observedSource = yield* readStripeOperation(db, seed.sourceOperationId);
        assert.strictEqual(observedSource.cancelAtPeriodEnd, true);
        assert.strictEqual(
          (yield* readStripeOperation(db, seed.operationId)).outcome,
          "unresolved",
        );
        Object.assign(transport.source.subscription.metadata, {
          synza_request_id: "later-metadata",
          synza_operation_id: "later-operation",
          synza_plan_version_id: "later-version",
          synza_transition_step: "later-step",
        });
        assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, claim), { changed: true });
        const accepted = yield* billingState(db);
        const targetId = accepted.stripeSubscriptions.find(
          (row) => row.id === seed.operationId,
        )!.resultAssignmentId;
        assert.strictEqual(
          accepted.subscriptions.find((row) => row.id === targetId)!.phase,
          "assigned",
        );
        assert.lengthOf(
          accepted.subscriptions.filter((row) => row.planVersionId === seed.targetVersionId),
          1,
        );
        const acceptedOperation = accepted.stripeSubscriptions.find(
          (row) => row.id === seed.operationId,
        )!;
        assert.include(acceptedOperation, {
          sourceCancellationRequestId: cancellation.requestId,
          accountId: cancellation.accountId,
          livemode: cancellation.livemode,
          outcome: "accepted",
          sourceSubscriptionId: seed.subscriptionId,
        });
        assert.isNull(acceptedOperation.pendingRequestId);
        if (phase === "renewed") {
          assert.isNotNull(
            accepted.subscriptions.find((row) => row.id === targetId)!.activationSequence,
          );
          assert(accepted.stripeInvoices.some((row) => row.invoiceId === "in_target_renewal"));
        }
        assert.lengthOf(
          transport.requests.filter((request) => request.method !== "GET"),
          2,
        );
        assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, claim), { changed: false });
        assert.deepStrictEqual(yield* billingState(db), accepted);
        const stale = yield* admit(db, lifecycleInput(seed, "evt_source_stale"));
        yield* consumeSubscriptionUpdate(options, stale);
        const replay = yield* billingState(db);
        assert.deepStrictEqual(replay.subscriptions, accepted.subscriptions);
        assert.deepStrictEqual(replay.entitlements, accepted.entitlements);
      }),
  );

  it.effect.each(["claim", "input", "request"] as const)(
    "fences changed %s after source cancellation without granting target access",
    (changed) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCrossCurrency(db);
        const transport = makeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.paid();
        const operation = yield* readStripeOperation(db, seed.operationId);
        const checkout = operation.action!;
        const input = completion(seed, checkout.requestId);
        const claim = yield* admit(db, input);
        const before = yield* billingState(db);
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        transport.beforeCancellation = () =>
          run(
            db.serializableTransaction((tx) =>
              Effect.gen(function* () {
                if (changed === "claim") {
                  yield* tx.update(app.synza_stripe_webhook_event, claim.eventRowId, {
                    claimId: crypto.randomUUID(),
                  });
                } else if (changed === "input") {
                  const [receipt] = yield* tx.all(
                    app.synza_stripe_webhook_event.where({ id: claim.eventRowId }),
                  );
                  if (receipt!.workKind !== "checkoutCompleted")
                    throw new Error("Expected Checkout recovery work.");
                  yield* tx.update(app.synza_stripe_webhook_event, claim.eventRowId, {
                    checkoutSessionId: "cs_substituted",
                  });
                } else {
                  yield* updateStripePurchase(tx, seed.operationId, {
                    pendingFirstAttemptAt: new Date(scheduledAt - 1),
                  });
                }
              }),
            ),
          );
        const error = yield* Effect.flip(consumeCheckoutCompleted(options, claim));
        assert.strictEqual(error.code, changed === "request" ? "OUTCOME_UNKNOWN" : "CONFLICT");
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "unresolved",
        );
        assert.strictEqual(after.webhookEvents[0]!.status, "processing");
        assert.isTrue(transport.source.subscription.cancel_at_period_end);
      }),
  );

  it.effect.each(["unpaid", "ineligible", "unknownCancellation"] as const)(
    "keeps %s webhook completion unresolved with no target grant",
    (reason) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCrossCurrency(db);
        const transport = makeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.paid();
        if (reason === "unpaid") transport.target.settlement.invoice.status = "uncollectible";
        if (reason === "ineligible") transport.target.settlement.subscription.status = "canceled";
        if (reason === "unknownCancellation") transport.unknownCancellation = true;
        const operation = yield* readStripeOperation(db, seed.operationId);
        const checkout = operation.action!;
        const claim = yield* admit(db, completion(seed, checkout.requestId));
        const before = yield* billingState(db);
        assert.strictEqual(
          (yield* Effect.flip(consumeCheckoutCompleted(options, claim))).code,
          "OUTCOME_UNKNOWN",
        );
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
        assert.strictEqual(after.webhookEvents[0]!.status, "processing");
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "unresolved",
        );
        if (reason !== "unknownCancellation")
          assert.lengthOf(
            transport.requests.filter((request) => request.method !== "GET"),
            1,
          );
      }),
  );

  it.effect(
    "closes expired unpaid Checkout without source cancellation and replays its terminal result",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCrossCurrency(db);
        const transport = makeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        Object.assign(transport.target.session, {
          status: "expired",
          subscription: null,
          payment_status: "unpaid",
        });
        const before = yield* billingState(db);
        assert.strictEqual(
          (yield* Effect.flip(subscribe(options, inputFor(seed)))).code,
          "CONFLICT",
        );
        const after = yield* billingState(db);
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "closedWithoutActivation",
        );
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.lengthOf(
          transport.requests.filter((request) => request.method !== "GET"),
          1,
        );
        const count = transport.requests.length;
        assert.strictEqual(
          (yield* Effect.flip(subscribe(options, inputFor(seed)))).code,
          "CONFLICT",
        );
        assert.strictEqual(transport.requests.length, count);
      }),
  );

  it.effect.each(["command", "lifecycle"] as const)(
    "accepts matching owned cancellation with changed metadata through %s recovery",
    (entry) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCrossCurrency(db);
        const transport = makeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.paid();
        transport.unknownCancellation = true;
        assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "pending");
        const before = yield* billingState(db);
        const operation = before.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        const cancellation = operation.action!;
        Object.assign(transport.source.subscription.metadata, cancellation.parameters!.metadata, {
          synza_request_id: "another-request",
          synza_operation_id: "another-operation",
          synza_plan_version_id: "another-version",
          synza_transition_step: "another-step",
        });
        transport.source.subscription.cancel_at_period_end = true;
        transport.source.subscription.cancel_at = boundary / 1000;
        const mutations = transport.requests.filter((request) => request.method !== "GET").length;
        if (entry === "command") {
          assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
        } else {
          const claim = yield* admit(db, lifecycleInput(seed, "evt_wrong_cancellation"));
          yield* consumeSubscriptionUpdate(options, claim);
          assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
        }
        const after = yield* billingState(db);
        const accepted = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(accepted.outcome, "accepted");
        assert.strictEqual(
          after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.phase,
          "ended",
        );
        assert.lengthOf(
          after.subscriptions.filter((row) => row.planVersionId === seed.targetVersionId),
          1,
        );
        assert.strictEqual(
          after.subscriptions.find((row) => row.id === accepted.resultAssignmentId)!.phase,
          "assigned",
        );
        assert.strictEqual(
          transport.requests.filter((request) => request.method !== "GET").length,
          mutations,
        );
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "accepted");
        assert.deepStrictEqual(yield* billingState(db), after);
      }),
  );

  it.effect.each(
    (["command", "lifecycle"] as const).flatMap((entry) =>
      (
        [
          "active sender",
          "verified active sender",
          "changed sender",
          "changed owner",
          "wrong boundary",
          "wrong price",
          "wrong scope",
          "wrong customer",
          "wrong resource",
          "removal",
        ] as const
      ).map((scenario) => ({ entry, scenario })),
    ),
  )(
    "does not accept changed cancellation metadata through $entry with $scenario",
    ({ entry, scenario }) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCrossCurrency(db);
        const transport = makeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.paid();
        transport.unknownCancellation = true;
        assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "pending");
        transport.source.subscription.cancel_at_period_end = true;
        transport.source.subscription.cancel_at =
          boundary / 1000 + (scenario === "wrong boundary" ? 1 : 0);
        if (scenario === "wrong boundary")
          transport.source.subscription.items.data[0]!.current_period_end++;
        if (scenario === "wrong price")
          transport.source.subscription.items.data[0]!.price.id = "price_unrelated";
        if (scenario === "wrong scope") transport.source.subscription.livemode = true;
        if (scenario === "wrong customer") transport.source.subscription.customer = "cus_unrelated";
        if (scenario === "wrong resource") transport.source.subscription.id = "sub_unrelated";
        transport.source.subscription.metadata.synza_request_id = "later-metadata";
        const operation = yield* readStripeOperation(db, seed.operationId);
        const before = yield* billingState(db);
        if (scenario === "removal")
          yield* billingTransaction(db, (tx) =>
            tx.update(app.synza_customers, operation.customerId, {
              removalId: crypto.randomUUID(),
            }),
          );
        if (scenario === "active sender" || scenario === "verified active sender")
          yield* billingTransaction(db, (tx) =>
            updateStripePurchase(tx, seed.operationId, {
              sourceCancellationRequestId:
                scenario === "verified active sender"
                  ? operation.action!.requestId
                  : operation.sourceCancellationRequestId,
              pendingSenderRevision: null,
            }),
          );
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const makeRequest = transport.httpClient.makeRequest;
        let sourceReads = 0;
        transport.httpClient.makeRequest = async (...args) => {
          const response = await makeRequest(...args);
          const readsSource =
            args[3] === "GET" &&
            new URL(args[2], "https://stripe.invalid").pathname ===
              `/v1/subscriptions/${seed.subscriptionId}`;
          if (readsSource) sourceReads++;
          if (scenario === "changed owner" && readsSource)
            await run(
              billingTransaction(db, (tx) =>
                tx.update(app.synza_purchases, seed.operationId, {
                  sourceAssignmentId: crypto.randomUUID(),
                }),
              ),
            );
          if (
            scenario === "changed sender" &&
            args[3] === "GET" &&
            new URL(args[2], "https://stripe.invalid").pathname ===
              `/v1/subscriptions/${seed.subscriptionId}`
          )
            await run(
              billingTransaction(db, (tx) =>
                updateStripePurchase(tx, seed.operationId, {
                  pendingSenderRevision: crypto.randomUUID(),
                }),
              ),
            );
          return response;
        };
        const mutations = transport.requests.filter((request) => request.method !== "GET").length;
        if (entry === "lifecycle") {
          const claim = yield* admit(db, lifecycleInput(seed, `evt_unsafe_${scenario}`));
          yield* Effect.flip(consumeSubscriptionUpdate(options, claim));
          if (scenario === "active sender" || scenario === "verified active sender")
            assert.strictEqual(sourceReads, 0);
        } else if (scenario === "removal") {
          yield* Effect.flip(subscribe(options, inputFor(seed)));
        } else {
          assert.strictEqual((yield* subscribe(options, inputFor(seed))).status, "pending");
        }
        if (scenario === "changed owner") {
          assert.isAbove(sourceReads, 0);
          const reads = transport.requests.length;
          const error = yield* Effect.flip(subscribe(options, inputFor(seed)));
          assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
          assert.strictEqual(transport.requests.length, reads);
        }
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.stripeInvoices, before.stripeInvoices);
        if (scenario === "changed owner")
          assert.deepStrictEqual(after.stripePurchaseExtensions, before.stripePurchaseExtensions);
        assert.strictEqual(
          after.purchases.find((row) => row.id === seed.operationId)!.outcome,
          "unresolved",
        );
        assert.strictEqual(
          transport.requests.filter((request) => request.method !== "GET").length,
          mutations,
        );
      }),
  );

  it.effect("rechecks the frozen cancellation request after its provider checkpoint", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedCrossCurrency(db);
      const transport = makeTransport(seed);
      const options = optionsFor(db, transport);
      yield* subscribe(options, inputFor(seed));
      transport.paid();
      const before = yield* billingState(db);
      let replaced = false;
      const changing: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              update: Effect.fnUntraced(function* (table, id, data, updateOptions) {
                yield* tx.update(table, id, data, updateOptions);
                const rows = yield* tx.all(
                  app.synza_stripe_subscription.where({ purchaseId: seed.operationId }),
                );
                if (id !== rows[0]?.id || replaced) return;
                if (rows[0]!.sourceCancellationRequestId === null) return;
                replaced = true;
                yield* tx.update(app.synza_stripe_subscription, id, {
                  pendingFirstAttemptAt: new Date(scheduledAt - 1),
                });
              }),
            }),
          ),
      };
      assert.strictEqual(
        (yield* Effect.flip(subscribe({ ...options, db: changing }, inputFor(seed)))).code,
        "OUTCOME_UNKNOWN",
      );
      assert.isTrue(replaced);
      const after = yield* billingState(db);
      assert.deepStrictEqual(after.subscriptions, before.subscriptions);
      assert.deepStrictEqual(after.entitlements, before.entitlements);
      assert.strictEqual(
        after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
        "unresolved",
      );
    }),
  );

  it.effect("does not treat interrupted cancellation submission as verified activation", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedCrossCurrency(db);
      const transport = makeTransport(seed);
      const options = optionsFor(db, transport);
      yield* subscribe(options, inputFor(seed));
      transport.paid();
      const operation = yield* readStripeOperation(db, seed.operationId);
      const checkout = operation.action!;
      const claim = yield* admit(db, completion(seed, checkout.requestId));
      const before = yield* billingState(db);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      transport.beforeCancellation = () =>
        run(Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))));
      const exit = yield* Effect.gen(function* () {
        const worker = yield* consumeCheckoutCompleted(options, claim).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const interrupt = yield* Fiber.interrupt(worker).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(interrupt);
        return yield* Fiber.await(worker);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      assert(Exit.isFailure(exit));
      assert(Cause.hasInterruptsOnly(exit.cause));
      const interrupted = yield* billingState(db);
      assert.deepStrictEqual(interrupted.subscriptions, before.subscriptions);
      assert.deepStrictEqual(interrupted.entitlements, before.entitlements);
      assert.strictEqual(interrupted.webhookEvents[0]!.status, "processing");
      const cancellation = interrupted.stripeSubscriptions.find(
        (row) => row.id === seed.operationId,
      )!.action!;
      assert.isNotNull(cancellation.senderRevision);
      assert.isUndefined(cancellation.observedResourceId);
      assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, claim), { changed: true });
      assert.lengthOf(
        transport.requests.filter((request) => request.method !== "GET"),
        2,
      );
    }),
  );

  it.effect(
    "recovers its original cancellation after confirmation persistence fails and lifecycle arrives first",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedCrossCurrency(db);
        const transport = makeTransport(seed);
        const options = optionsFor(db, transport);
        yield* subscribe(options, inputFor(seed));
        transport.paid();
        const before = yield* billingState(db);
        const operation = before.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        const checkout = operation.action!;
        const claim = yield* admit(db, completion(seed, checkout.requestId));
        let rejected = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, updateOptions) {
                  yield* tx.update(table, id, data, updateOptions);
                  const rows = yield* tx.all(
                    app.synza_stripe_subscription.where({ purchaseId: seed.operationId }),
                  );
                  if (id !== rows[0]?.id) return;
                  if (rows[0]!.sourceCancellationRequestId !== null) {
                    rejected = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: new Error("Lost cancellation confirmation."),
                    });
                  }
                }),
              }),
            ),
        };
        assert.strictEqual(
          (yield* Effect.flip(consumeCheckoutCompleted({ ...options, db: failing }, claim))).code,
          "SERVICE_UNAVAILABLE",
        );
        assert.isTrue(rejected);
        const pending = yield* readStripeOperation(db, seed.operationId);
        const cancellation = pending.action!;
        assert.isUndefined(cancellation.observedResourceId);
        assert.isNotNull(cancellation.senderRevision);
        const lifecycle = yield* admit(db, lifecycleInput(seed, "evt_source_before_confirmation"));
        yield* consumeSubscriptionUpdate(options, lifecycle);
        const observed = yield* billingState(db);
        assert.strictEqual(
          observed.stripeSubscriptions.find((row) => row.id === seed.sourceOperationId)!
            .cancelAtPeriodEnd,
          true,
        );
        assert.deepStrictEqual(observed.subscriptions, before.subscriptions);
        assert.deepStrictEqual(observed.entitlements, before.entitlements);
        assert.deepStrictEqual(yield* consumeCheckoutCompleted(options, claim), { changed: true });
        const accepted = yield* readStripeOperation(db, seed.operationId);
        assert.strictEqual(accepted.outcome, "accepted");
        assert.include(accepted, {
          sourceCancellationRequestId: cancellation.requestId,
          accountId: cancellation.accountId,
          livemode: cancellation.livemode,
          sourceSubscriptionId: seed.subscriptionId,
        });
        assert.isNull(accepted.pendingRequestId);
        assert.lengthOf(
          transport.requests.filter((request) => request.method !== "GET"),
          2,
        );
      }),
  );
});
