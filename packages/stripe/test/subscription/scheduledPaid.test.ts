import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, sqlite } from "jazz-tools/backend";
import { Jazz, JazzError, type JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { feature, plan, SynzaError } from "synza";
import { acceptReadyVersions, retainCatalogVersions } from "synza/effect";
import { stripeApiVersion } from "../../src/internal/stripeRequest.ts";
import { startStripeBilling } from "../../src/setup/stripe.runtime.ts";
import { RetainedRequestsReadSchema } from "../../src/jazz/stripe.payloads.ts";
import { consumeSubscriptionUpdate } from "../../src/subscription/consumeLifecycleNotification.ts";
import { receiveWebhookEvent } from "../../src/webhook/receiveEvent.ts";
import { claimWebhookEvent } from "../../src/webhook/attempts.ts";
import { makeStripeWebhookIngress } from "../../src/webhook/webhook.ingress.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };
import {
  makeInvoicePaidTransport,
  renewalEndsAt,
  seedInvoicePaid,
} from "../fixtures/invoicePaid.fixture.ts";
import {
  boundary,
  makeScheduledFreeTransport,
  scheduledAt,
  sourceStartsAt,
} from "../fixtures/scheduledFree.fixture.ts";
import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";

// Equal-priced, different Plans use scheduled replacement. Keep the existing
// 2000-cent card settlement double, but bind all target facts to a new version.
const seedScheduledPaid = Effect.fnUntraced(function* (db: JazzDb) {
  const original = yield* seedInvoicePaid(db);
  const fresh = feature({ id: "fresh", kind: "metered", unit: "unit" });
  const continued = feature({ id: "continued", kind: "metered", unit: "unit" });
  const versions = yield* retainCatalogVersions(db, app, {
    taxTreatment: "exclusive",
    plans: [
      plan({
        id: "equalpaid",
        group: "main",
        price: { amount: 20, interval: "month" },
        includes: [
          fresh({ limit: 5, reset: "month", replacementPolicy: "fresh" }),
          continued({ limit: 5, reset: "month", replacementPolicy: "continue" }),
        ],
      }),
    ],
  });
  const version = versions[0]!;
  const stripePriceId = "price_equalpaid";
  const stripeProductId = "prod_equalpaid";
  const scheduleId = "sub_sched_equalpaid";
  const metadata = {
    synza_operation_id: original.operationId,
    synza_plan_version_id: version.id,
    synza_request_id: original.requestId,
    synza_transition_step: "updateSchedule",
  };
  yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(app.synza_stripe_product, {
        planId: version.planId,
        planVersionId: version.id,
        stripeProductId,
        stripePriceId,
        publicationScope: "acct_local:false",
        mappingVerifiedAt: new Date(scheduledAt),
        recordedAt: new Date(scheduledAt),
        updatedAt: new Date(scheduledAt),
      });
      yield* tx.update(app.synza_subscriptions, original.targetAssignmentId, {
        planVersionId: version.id,
      });
      yield* tx.update(app.synza_stripe_subscription, original.operationId, {
        planVersionId: version.id,
        capturedIntent: {
          planId: version.planId,
          successUrl: "https://example.test/success",
          cancelUrl: "https://example.test/cancel",
        },
        subscriptionScheduleId: scheduleId,
        retainedRequests: [
          {
            requestId: original.requestId,
            outcome: "verifiedResult",
            accountId: "acct_local",
            livemode: false,
            method: "POST",
            route: `/v1/subscription_schedules/${scheduleId}`,
            idempotencyKey: original.requestId,
            apiVersion: stripeApiVersion,
            parameters: {
              end_behavior: "release",
              proration_behavior: "none",
              metadata,
              phases: [
                {
                  start_date: sourceStartsAt / 1000,
                  end_date: boundary / 1000,
                  items: [{ price: original.stripePriceId, quantity: 1 }],
                  proration_behavior: "none",
                },
                {
                  start_date: boundary / 1000,
                  duration: { interval: "month", interval_count: 1 },
                  items: [{ price: stripePriceId, quantity: 1 }],
                  metadata,
                  proration_behavior: "none",
                  billing_cycle_anchor: "phase_start",
                  collection_method: "charge_automatically",
                },
              ],
            },
            firstAttemptAt: new Date(scheduledAt).toISOString(),
            senderFinishedAt: new Date(scheduledAt).toISOString(),
            targetResourceId: scheduleId,
            observedResourceId: scheduleId,
            outcomeObservedAt: new Date(scheduledAt).toISOString(),
          },
        ],
      });
    }),
  );
  yield* acceptReadyVersions(db, app, versions, () => Effect.void);
  return {
    ...original,
    targetVersionId: version.id,
    targetPriceId: stripePriceId,
    targetProductId: stripeProductId,
    scheduleId,
    input: {
      version: 1 as const,
      kind: "lifecycle" as const,
      webhookIdentities: {
        ...original.input.webhookIdentities,
        eventId: "evt_scheduled_paid",
        type: "customer.subscription.updated" as const,
        operationId: original.operationId,
        planVersionId: version.id,
      },
    },
  };
});

function makeScheduledPaidTransport(seed: Effect.Success<ReturnType<typeof seedScheduledPaid>>) {
  const target = {
    ...seed,
    freeVersionId: seed.targetVersionId,
    paidVersionId: seed.targetVersionId,
    sourceOperationId: seed.operationId,
    stripePriceId: seed.targetPriceId,
    stripeProductId: seed.targetProductId,
  };
  const settlement = makeInvoicePaidTransport({
    ...target,
    input: {
      version: 1,
      kind: "invoicePaid",
      webhookIdentities: {
        ...seed.input.webhookIdentities,
        type: "invoice.paid",
      },
      invoiceId: "in_renewal",
      lines: [
        {
          subscriptionItemId: seed.subscriptionItemId,
          periodStartsAt: boundary / 1000,
          periodEndsAt: renewalEndsAt / 1000,
        },
      ],
    },
  });
  const current = makeScheduledFreeTransport(target);
  current.item.current_period_start = boundary / 1000;
  current.item.current_period_end = renewalEndsAt / 1000;
  Object.assign(settlement.subscription, {
    latest_invoice: settlement.invoice.id,
    billing_cycle_anchor: boundary / 1000,
    cancel_at_period_end: false,
    cancel_at: null,
    schedule: seed.scheduleId,
  });
  const requests: Array<{ method: string; path: string }> = [];
  const httpClient: Stripe.HttpClient = {
    getClientName: () => "scheduled-paid-read-only",
    makeRequest: async (...args) => {
      const [, , path, method] = args;
      requests.push({ method, path });
      // The settlement double owns Price and invoice/card reads. Its original
      // renewal path does not need current item enumeration; activation does.
      if (new URL(path, "https://stripe.invalid").pathname === "/v1/subscription_items")
        return current.httpClient.makeRequest(...args);
      return settlement.httpClient.makeRequest(...args);
    },
  };
  return { settlement, current, requests, httpClient };
}

const admit = Effect.fnUntraced(function* (
  db: JazzDb,
  input: Parameters<typeof receiveWebhookEvent>[1],
) {
  const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
  const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
  assert.isNotNull(claim);
  return claim!;
});

const signingSecret = "whsec_scheduled_paid_fixture";
function signedUpdate(seed: Effect.Success<ReturnType<typeof seedScheduledPaid>>) {
  const identities = seed.input.webhookIdentities;
  const payload = JSON.stringify({
    id: identities.eventId,
    object: "event",
    type: identities.type,
    api_version: stripeApiVersion,
    livemode: false,
    data: {
      object: {
        id: identities.subscriptionId,
        object: "subscription",
        customer: identities.stripeCustomerId,
        livemode: false,
        metadata: {
          synza_operation_id: identities.operationId,
          synza_plan_version_id: identities.planVersionId,
        },
      },
    },
  });
  return new Request("https://app.example/synza/webhook", {
    method: "POST",
    body: payload,
    headers: {
      "stripe-signature": Stripe.webhooks.generateTestHeaderString({
        payload,
        secret: signingSecret,
      }),
    },
  });
}

// @lat: [[subscriptions#Scheduled activation]]
// @lat: [[stripeExecution#Processing and recovery decisions]]
describe("Signed scheduled paid updates", () => {
  it.effect(
    "automatically activates the original target prospectively and preserves duplicate state",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledPaid(db);
        const transport = makeScheduledPaidTransport(seed);
        const now = boundary + 86_400_000;
        yield* TestClock.setTime(now);
        const runtime = yield* startStripeBilling({
          db,
          tables: app,
          apiKey: "unused_test_key",
          signingSecret,
          stripeConfig: { httpClient: transport.httpClient },
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
        });
        const before = yield* billingState(db);
        assert.strictEqual((yield* runtime.effects.handler(signedUpdate(seed))).status, 200);
        yield* TestClock.adjust("1 second");
        yield* Stream.runHead(
          db
            .stream(
              app.synza_stripe_webhook_event.where({
                eventId: seed.input.webhookIdentities.eventId,
              }),
            )
            .pipe(Stream.filter((rows) => rows[0]?.status === "processed")),
        );
        const accepted = yield* billingState(db);
        const target = accepted.subscriptions.find((row) => row.id === seed.targetAssignmentId)!;
        const source = accepted.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
        assert.strictEqual(target.planVersionId, seed.targetVersionId);
        assert.strictEqual(target.phase, "assigned");
        assert.strictEqual(source.phase, "ended");
        assert.isAtLeast(target.effectiveAt!.getTime(), now);
        assert.deepStrictEqual(target.activationAcceptedAt, target.effectiveAt);
        const allowances = accepted.entitlements.filter((row) => row.subscriptionId === target.id);
        assert.lengthOf(allowances, 2);
        assert(allowances.every((row) => row.limit === 5n && row.baseConsumed === 0n));
        assert.lengthOf(accepted.stripeInvoices, 1);
        assert.strictEqual(accepted.stripeInvoices[0]!.amountPaid, 2000n);
        assert.strictEqual(
          accepted.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "accepted",
        );
        assert.deepStrictEqual(accepted.webhookEvents[0]!.processingInput, seed.input);
        assert.deepStrictEqual(accepted.reportReceipts, before.reportReceipts);
        const reads = transport.requests.length;
        assert.strictEqual((yield* runtime.effects.handler(signedUpdate(seed))).status, 200);
        assert.deepStrictEqual(yield* billingState(db), accepted);
        assert.strictEqual(transport.requests.length, reads);
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );

  it.effect("discovers the original signed update after SQLite reopen without redelivery", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "synza-paid-update-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const open = Effect.fnUntraced(function* () {
        const backend = yield* Effect.acquireRelease(
          Effect.sync(() => createJazz({ app, permissions, store: sqlite({ path: directory }) })),
          (value) => Effect.promise(() => value.close()),
        );
        yield* Effect.promise(() => backend.ready());
        return Jazz.fromDb(backend.db);
      });
      const retained = yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* open();
          const seed = yield* seedScheduledPaid(db);
          yield* TestClock.setTime(boundary);
          const transport = makeScheduledPaidTransport(seed);
          const ingress = makeStripeWebhookIngress({
            db,
            tables: app,
            apiKey: "unused_test_key",
            signingSecret,
            stripeConfig: { httpClient: transport.httpClient },
            destination: { accountId: "acct_local", livemode: false },
          });
          assert.strictEqual((yield* ingress(signedUpdate(seed))).status, 200);
          assert.isEmpty(transport.requests);
          const before = yield* billingState(db);
          assert.strictEqual(before.webhookEvents[0]!.status, "pending");
          return { seed, before };
        }),
      );
      const db = yield* open();
      assert.deepStrictEqual(yield* billingState(db), retained.before);
      const transport = makeScheduledPaidTransport(retained.seed);
      yield* startStripeBilling({
        db,
        tables: app,
        apiKey: "unused_test_key",
        signingSecret,
        stripeConfig: { httpClient: transport.httpClient },
        returnUrlBase: "https://app.example",
        approvedReturnOrigins: ["https://app.example"],
      });
      yield* Stream.runHead(
        db
          .stream(
            app.synza_stripe_webhook_event.where({
              eventId: retained.seed.input.webhookIdentities.eventId,
            }),
          )
          .pipe(Stream.filter((rows) => rows[0]?.status === "processed")),
      );
      const after = yield* billingState(db);
      const event = after.webhookEvents[0]!;
      assert.strictEqual(event.id, retained.before.webhookEvents[0]!.id);
      assert.deepStrictEqual(event.processingInput, retained.seed.input);
      assert.deepStrictEqual(event.receivedAt, retained.before.webhookEvents[0]!.receivedAt);
      assert.strictEqual(event.attemptCount, 1);
      assert.strictEqual(
        after.subscriptions.find((row) => row.id === retained.seed.targetAssignmentId)!.phase,
        "assigned",
      );
      assert.strictEqual(
        after.subscriptions.find((row) => row.id === retained.seed.sourceAssignmentId)!.phase,
        "ended",
      );
      assert.lengthOf(
        after.entitlements.filter((row) => row.subscriptionId === retained.seed.targetAssignmentId),
        2,
      );
      assert.lengthOf(after.stripeInvoices, 1);
      assert(transport.requests.every((request) => request.method === "GET"));
    }),
  );

  // @lat: [[stripeNotifications#Notifications and reconciliation]]
  it.effect(
    "blocks an older signed identity when current metadata has advanced without changing billing",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledPaid(db);
        const transport = makeScheduledPaidTransport(seed);
        transport.settlement.subscription.metadata.synza_operation_id = "operation_later";
        yield* TestClock.setTime(boundary);
        const before = yield* billingState(db);
        const runtime = yield* startStripeBilling({
          db,
          tables: app,
          apiKey: "unused_test_key",
          signingSecret,
          stripeConfig: { httpClient: transport.httpClient },
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
        });
        assert.strictEqual((yield* runtime.effects.handler(signedUpdate(seed))).status, 200);
        yield* TestClock.adjust("1 second");
        yield* Stream.runHead(
          db
            .stream(
              app.synza_stripe_webhook_event.where({
                eventId: seed.input.webhookIdentities.eventId,
              }),
            )
            .pipe(Stream.filter((rows) => rows[0]?.status === "blocked")),
        );
        const blocked = yield* billingState(db);
        assert.deepStrictEqual({ ...blocked, webhookEvents: [] }, before);
        assert.deepStrictEqual(blocked.webhookEvents[0]!.processingInput, seed.input);
        assert.strictEqual(blocked.webhookEvents[0]!.blockedReason, "evidence_unavailable");
        assert.isNull(blocked.webhookEvents[0]!.processedAt);
        assert.strictEqual((yield* runtime.effects.handler(signedUpdate(seed))).status, 200);
        assert.deepStrictEqual(yield* billingState(db), blocked);
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );
});

// @lat: [[subscriptions#Scheduled activation]]
// @lat: [[stripeExecution#Processing and recovery decisions]]
// Native Jazz memory and Stripe HTTP doubles. No live Stripe, signed ingress,
// schedule creation, or public processor lifecycle is verified here.
describe("Scheduled paid lifecycle activation", () => {
  // @lat: [[stripeNotifications#Notifications and reconciliation]]
  it.effect("projects defaults onto the target linked during the same lifecycle acceptance", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledPaid(db);
      yield* TestClock.setTime(boundary + 86_400_000);
      const before = (yield* db.all(
        app.synza_stripe_subscription.where({ id: seed.operationId }),
      ))[0]!;
      assert.isNull(before.subscriptionId);
      const transport = makeScheduledPaidTransport(seed);
      Object.assign(transport.settlement.subscription, { default_payment_method: "pm_target" });
      const claim = yield* admit(db, { ...seed.input, observePaymentDefault: true });
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
      };
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, claim), { changed: true });
      const accepted = yield* billingState(db);
      const target = accepted.subscriptions.find((row) => row.id === seed.targetAssignmentId)!;
      const source = accepted.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
      assert.strictEqual(target.phase, "assigned");
      assert.strictEqual(source.phase, "ended");
      const operation = accepted.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
      assert.strictEqual(operation.outcome, "accepted");
      assert.strictEqual(operation.resultAssignmentId, target.id);
      assert.lengthOf(accepted.stripeInvoices, 1);
      const invoice = accepted.stripeInvoices[0]!;
      assert.strictEqual(invoice.customerId, seed.customerRowId);
      assert.strictEqual(invoice.invoiceId, "in_renewal");
      assert.strictEqual(invoice.total, 2000n);
      assert.strictEqual(invoice.amountPaid, 2000n);
      assert.strictEqual(invoice.amountRemaining, 0n);
      const targets = yield* db.all(
        app.synza_stripe_subscription.where({ subscriptionId: seed.subscriptionId }),
      );
      assert.isTrue(targets.some((row) => row.id === seed.operationId));
      for (const target of targets) {
        assert.strictEqual(target.defaultPaymentMethodId, "pm_target");
        assert.isString(target.paymentDefaultRevision);
      }
      const receipt = (yield* db.all(
        app.synza_stripe_webhook_event.where({ id: claim.eventRowId }),
      ))[0]!;
      assert.strictEqual(receipt.status, "processed");
    }),
  );

  it.effect("accepts the original target, invoice, Allowances and completion once", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledPaid(db);
      // Late verification must not backdate new access to the provider period.
      const now = boundary + 86_400_000;
      yield* TestClock.setTime(now);
      const claim = yield* admit(db, seed.input);
      const before = yield* billingState(db);
      const transport = makeScheduledPaidTransport(seed);
      let callbacks = 0;
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
        on: {
          "customer.updated": () => {
            callbacks++;
          },
        },
      };
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, claim), { changed: true });
      const accepted = yield* billingState(db);
      const target = accepted.subscriptions.find((row) => row.id === seed.targetAssignmentId)!;
      const source = accepted.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
      assert.lengthOf(accepted.subscriptions, before.subscriptions.length);
      assert.strictEqual(target.planVersionId, seed.targetVersionId);
      assert.strictEqual(target.sourceAssignmentId, seed.sourceAssignmentId);
      assert.strictEqual(target.phase, "assigned");
      assert.deepStrictEqual(target.effectiveAt, new Date(now));
      assert.deepStrictEqual(target.activationAcceptedAt, new Date(now));
      assert.deepStrictEqual(target.acceptedCoverage, [
        {
          startsAt: new Date(now).toISOString(),
          endsAt: new Date(renewalEndsAt).toISOString(),
        },
      ]);
      assert.strictEqual(source.phase, "ended");
      assert.deepStrictEqual(source.endedAt, new Date(now));
      assert.strictEqual(source.endSequence, target.activationSequence);
      const operation = accepted.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
      assert.strictEqual(operation.outcome, "accepted");
      assert.strictEqual(operation.resultAssignmentId, target.id);
      assert.strictEqual(operation.sourceAssignmentId, source.id);
      assert.strictEqual(operation.subscriptionId, seed.subscriptionId);
      assert.strictEqual(operation.subscriptionScheduleId, seed.scheduleId);
      assert.deepStrictEqual(operation.outcomeRecordedAt, new Date(now));
      assert.deepStrictEqual(operation.appliedTerms, {
        subscriptionItemId: seed.subscriptionItemId,
        priceId: seed.targetPriceId,
      });
      assert.deepStrictEqual(operation.itemPeriods, [
        {
          subscriptionItemId: seed.subscriptionItemId,
          periodStartAt: new Date(boundary).toISOString(),
          periodEndAt: new Date(renewalEndsAt).toISOString(),
        },
      ]);
      assert.deepStrictEqual(
        accepted.stripeSubscriptions.find((row) => row.id === seed.sourceOperationId),
        before.stripeSubscriptions.find((row) => row.id === seed.sourceOperationId),
      );
      const allowances = accepted.entitlements.filter((row) => row.subscriptionId === target.id);
      assert.sameMembers(
        allowances.map(
          (row) => accepted.features.find((value) => value.id === row.featureId)!.featureId,
        ),
        ["fresh", "continued"],
      );
      for (const row of allowances) {
        const featureId = accepted.features.find((value) => value.id === row.featureId)!.featureId;
        const predecessor = before.entitlements.find(
          (value) => value.subscriptionId === source.id && value.featureId === row.featureId,
        )!;
        assert.strictEqual(row.limit, 5n);
        assert.strictEqual(row.baseConsumed, 0n);
        assert.isNotEmpty(row.periodId);
        assert.isAbove(row.accountingEvents.length, 0);
        assert.deepStrictEqual(
          row.anchorAt,
          new Date(featureId === "fresh" ? now : sourceStartsAt),
        );
        assert.strictEqual(row.periodOrdinal, featureId === "fresh" ? 0n : 1n);
        if (featureId === "continued")
          assert.strictEqual(row.predecessorEntitlementId, predecessor.id);
      }
      assert.deepStrictEqual(accepted.reportReceipts, before.reportReceipts);
      assert.lengthOf(accepted.stripeInvoices, 1);
      const invoice = accepted.stripeInvoices[0]!;
      assert.strictEqual(invoice.customerId, seed.customerRowId);
      assert.strictEqual(invoice.invoiceId, "in_renewal");
      assert.strictEqual(invoice.total, 2000n);
      assert.strictEqual(invoice.amountPaid, 2000n);
      assert.strictEqual(invoice.amountRemaining, 0n);
      assert.deepStrictEqual(invoice.lineEvidence, [
        {
          lineId: "il_renewal",
          operationId: seed.operationId,
          assignmentId: target.id,
          subscriptionId: seed.subscriptionId,
          subscriptionItemId: seed.subscriptionItemId,
          priceId: seed.targetPriceId,
          periodStartsAt: new Date(boundary).toISOString(),
          periodEndsAt: new Date(renewalEndsAt).toISOString(),
          proration: false,
        },
      ]);
      assert.deepStrictEqual(invoice.paymentSummaries, [
        {
          invoicePaymentId: "inpay_renewal",
          paymentType: "charge",
          paymentId: "ch_renewal",
          status: "paid",
          amountPaid: "2000",
        },
      ]);
      const event = accepted.webhookEvents.find((row) => row.id === claim.eventRowId)!;
      assert.strictEqual(event.status, "processed");
      assert.deepStrictEqual(event.processedAt, new Date(now));
      assert.isNull(event.claimId);
      assert.strictEqual(callbacks, 1);
      const reads = transport.requests.length;
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, claim), { changed: false });
      assert.deepStrictEqual(yield* billingState(db), accepted);
      assert.strictEqual(transport.requests.length, reads);
      assert(transport.requests.every((request) => request.method === "GET"));
      assert.strictEqual(callbacks, 1);
    }),
  );

  // @lat: [[stripe#Operation identity and correlation]]
  it.effect.each(["operation", "version", "customer", "subscription", "destination"] as const)(
    "rejects wrong original %s without accepting local billing",
    (changed) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledPaid(db);
        yield* TestClock.setTime(boundary);
        const transport = makeScheduledPaidTransport(seed);
        const identities = {
          ...seed.input.webhookIdentities,
          ...(changed === "operation" ? { operationId: seed.sourceOperationId } : {}),
          ...(changed === "version" ? { planVersionId: seed.paidVersionId } : {}),
          ...(changed === "customer" ? { stripeCustomerId: "cus_wrong" } : {}),
          ...(changed === "subscription" ? { subscriptionId: "sub_wrong" } : {}),
          ...(changed === "destination" ? { accountId: "acct_wrong" } : {}),
        };
        const claim = yield* admit(db, { ...seed.input, webhookIdentities: identities });
        const before = yield* billingState(db);
        const error = yield* Effect.flip(
          consumeSubscriptionUpdate(
            {
              db,
              tables: app,
              apiKey: "unused-local-key",
              stripeConfig: { httpClient: transport.httpClient },
            },
            claim,
          ),
        );
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.lengthOf(transport.requests, 0);
      }),
  );

  // @lat: [[subscriptions#Qualifying settlement]]
  it.effect.each([
    "price",
    "applied operation",
    "invoice operation",
    "settlement",
    "schedule",
  ] as const)("rejects conflicting %s evidence without activation or completion", (changed) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledPaid(db);
      yield* TestClock.setTime(boundary);
      const transport = makeScheduledPaidTransport(seed);
      if (changed === "price") transport.current.item.price.id = seed.stripePriceId;
      else if (changed === "applied operation")
        transport.settlement.subscription.metadata.synza_operation_id = seed.sourceOperationId;
      else if (changed === "invoice operation")
        transport.settlement.invoice.parent.subscription_details.metadata.synza_operation_id =
          seed.sourceOperationId;
      else if (changed === "settlement") transport.settlement.payment.amount_paid = 1999;
      else
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_stripe_subscription, seed.operationId, {
            subscriptionScheduleId: "sub_sched_wrong",
          }),
        );
      const claim = yield* admit(db, seed.input);
      const before = yield* billingState(db);
      let callbacks = 0;
      const error = yield* Effect.flip(
        consumeSubscriptionUpdate(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient },
            on: {
              "customer.updated": () => {
                callbacks++;
              },
            },
          },
          claim,
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(callbacks, 0);
      assert(transport.requests.every((request) => request.method === "GET"));
    }),
  );

  it.effect("fences a changed retained updateSchedule request during payment verification", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledPaid(db);
      yield* TestClock.setTime(boundary);
      const claim = yield* admit(db, seed.input);
      const transport = makeScheduledPaidTransport(seed);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
      transport.settlement.beforeInvoiceRead = () =>
        runWithServices(
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
      let callbacks = 0;
      const worker = yield* Effect.forkChild(
        Effect.flip(
          consumeSubscriptionUpdate(
            {
              db,
              tables: app,
              apiKey: "unused-local-key",
              stripeConfig: { httpClient: transport.httpClient },
              on: {
                "customer.updated": () => {
                  callbacks++;
                },
              },
            },
            claim,
          ),
        ),
      );
      yield* Deferred.await(entered);
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          const operations = yield* tx.all(
            app.synza_stripe_subscription.where({ id: seed.operationId }),
          );
          const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
            operations[0]!.retainedRequests,
          );
          // Keep updatedAt unchanged: retained original parameters themselves must
          // fence acceptance, not merely the operation timestamp.
          yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
            retainedRequests: requests.map((request) => ({
              ...request,
              parameters: { ...request.parameters, end_behavior: "cancel" },
              ownedEmptyMetadataKeys: request.ownedEmptyMetadataKeys
                ? [...request.ownedEmptyMetadataKeys]
                : undefined,
            })),
          });
        }),
      );
      const before = yield* billingState(db);
      yield* Deferred.succeed(release, undefined);
      const error = yield* Fiber.join(worker);
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(callbacks, 0);
      assert(transport.requests.every((request) => request.method === "GET"));
    }),
  );

  // @lat: [[storage#Jazz transaction acceptance]]
  it.effect(
    "rolls back paid activation and invoice evidence when completion persistence fails",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledPaid(db);
        yield* TestClock.setTime(boundary);
        const claim = yield* admit(db, seed.input);
        const transport = makeScheduledPaidTransport(seed);
        const before = yield* billingState(db);
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, options) {
                  yield* tx.update(table, id, data, options);
                  if (id === claim.eventRowId)
                    return yield* new JazzError({
                      operation: "update",
                      cause: new Error("Injected completion persistence failure."),
                    });
                }),
              }),
            ),
        };
        let callbacks = 0;
        const options = {
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
          on: {
            "customer.updated": () => {
              callbacks++;
            },
          },
        };
        const error = yield* Effect.flip(
          consumeSubscriptionUpdate({ ...options, db: failing }, claim),
        );
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.strictEqual(callbacks, 0);
        assert.deepStrictEqual(yield* consumeSubscriptionUpdate({ ...options, db }, claim), {
          changed: true,
        });
        assert.strictEqual(callbacks, 1);
      }),
  );
});
