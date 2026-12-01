import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, sqlite } from "jazz-tools/backend";
import { Jazz, JazzError, JazzWriteRejected, type JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";

import { plan } from "synza";
import {
  acceptReadyVersions,
  activateScheduledAssignment,
  billingTransaction,
  clearFutureAssignment,
  retainCatalogVersions,
  scheduleAssignment,
  terminateAssignment,
} from "synza/effect";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { RetainedRequestsReadSchema } from "#jazz/stripe.payloads.ts";
import { consumeScheduleNotification } from "#subscription/consumeScheduleNotification.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";
import { makeStripeWebhookIngress } from "#webhook/webhook.ingress.ts";

import {
  assertCompactedWebhookWork,
  billingState,
  openWebhookStore,
  startStripeBilling,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };
import {
  boundary,
  makeScheduledFreeTransport,
  scheduledAt,
  seedScheduledFree,
  sourceStartsAt,
} from "../fixtures/scheduledFree.fixture.ts";

const seedSchedule = Effect.fnUntraced(function* (db: JazzDb) {
  const seed = yield* seedScheduledFree(db);
  const versions = yield* retainCatalogVersions(db, app, {
    taxTreatment: "exclusive",
    plans: [
      plan({ id: "lower", group: "main", price: { amount: 10, interval: "month" }, includes: [] }),
    ],
  });
  const version = versions[0]!;
  const metadata = {
    synza_operation_id: seed.operationId,
    synza_plan_version_id: version.id,
    synza_request_id: String(seed.requestId),
    synza_transition_step: "updateSchedule",
  };
  const targetEnd = Date.parse("2026-03-10T00:00:00.000Z") / 1000;
  const phases = [
    {
      start_date: sourceStartsAt / 1000,
      end_date: boundary / 1000,
      items: [{ price: seed.stripePriceId, quantity: 1 }],
      metadata: {},
      proration_behavior: "none",
      billing_cycle_anchor: null,
    },
    {
      start_date: boundary / 1000,
      end_date: targetEnd,
      items: [{ price: "price_lower", quantity: 1 }],
      metadata,
      proration_behavior: "none",
      billing_cycle_anchor: "phase_start",
    },
  ];
  const createRequestId = "10000000-0000-4000-8000-000000000001";
  const request = (requestId: string, route: string, parameters: Record<string, unknown>) => ({
    requestId,
    outcome: "verifiedResult" as const,
    accountId: "acct_local",
    livemode: false,
    method: "POST" as const,
    route,
    parameters,
    apiVersion: stripeApiVersion,
    firstAttemptAt: new Date(scheduledAt).toISOString(),
    senderFinishedAt: new Date(scheduledAt).toISOString(),
    observedResourceId: "sched_local",
    ...(requestId === seed.requestId ? { targetResourceId: "sched_local" } : {}),
  });
  yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(app.synza_stripe_product, {
        planId: version.planId,
        planVersionId: version.id,
        stripeProductId: "prod_lower",
        stripePriceId: "price_lower",
        publicationScope: "acct_local:false",
        mappingVerifiedAt: new Date(scheduledAt),
        recordedAt: new Date(scheduledAt),
        updatedAt: new Date(scheduledAt),
      });
      yield* tx.update(app.synza_subscriptions, seed.targetAssignmentId, {
        planVersionId: version.id,
      });
      yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
        planVersionId: version.id,
        subscriptionScheduleId: "sched_local",
        capturedIntent: {
          planId: "lower",
          successUrl: "https://example.test/success",
          cancelUrl: "https://example.test/cancel",
        },
        retainedRequests: [
          request(createRequestId, "/v1/subscription_schedules", {
            from_subscription: seed.subscriptionId,
          }),
          request(seed.requestId, "/v1/subscription_schedules/sched_local", {
            metadata,
            end_behavior: "release",
            proration_behavior: "none",
            phases: [
              phases[0],
              {
                start_date: boundary / 1000,
                items: [{ price: "price_lower", quantity: 1 }],
                metadata,
                duration: { interval: "month", interval_count: 1 },
                proration_behavior: "none",
                billing_cycle_anchor: "phase_start",
              },
            ],
          }),
        ],
      });
    }),
  );
  yield* acceptReadyVersions(db, app, versions, () => Effect.void);
  const source = makeScheduledFreeTransport(seed);
  source.subscription.cancel_at_period_end = false;
  source.subscription.cancel_at = null;
  source.subscription.schedule = "sched_local";
  const schedule = {
    id: "sched_local",
    customer: seed.stripeCustomerId,
    livemode: false,
    subscription: seed.subscriptionId as string | null,
    released_subscription: null as string | null,
    status: "active" as "active" | "released" | "canceled" | "completed",
    metadata,
    end_behavior: "release",
    phases,
    current_phase: { start_date: sourceStartsAt / 1000, end_date: boundary / 1000 },
    canceled_at: null as number | null,
    released_at: null as number | null,
    completed_at: null as number | null,
  };
  const invoices: object[] = [];
  const httpClient: Stripe.HttpClient = {
    getClientName: () => "schedule-notification-read-only",
    makeRequest: async (...args) => {
      const [, , path, method] = args;
      const url = new URL(path, "https://stripe.invalid");
      let data: unknown;
      source.requests.push({ method, path });
      if (method !== "GET") throw new Error("Schedule notifications must not write to Stripe.");
      if (url.pathname === "/v1/subscription_schedules/sched_local") data = schedule;
      else if (url.pathname === "/v1/invoices") {
        assert.strictEqual(url.searchParams.get("customer"), seed.stripeCustomerId);
        assert.strictEqual(url.searchParams.get("subscription"), seed.subscriptionId);
        assert.strictEqual(url.searchParams.get("created[gte]"), String(scheduledAt / 1000));
        assert.strictEqual(url.searchParams.get("created[lte]"), null);
        assert.strictEqual(url.searchParams.get("created[gt]"), null);
        assert.strictEqual(url.searchParams.get("created[lt]"), null);
        data = { object: "list", data: invoices, has_more: false };
      } else if (url.pathname === `/v1/subscriptions/${seed.subscriptionId}`) {
        data = { ...source.subscription, items: { data: [source.item], has_more: false } };
      } else return source.httpClient.makeRequest(...args);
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
  const input = {
    kind: "schedule",
    eventId: "evt_schedule",
    type: "subscription_schedule.updated",
    apiVersion: stripeApiVersion,
    accountId: "acct_local",
    livemode: false,
    stripeCustomerId: seed.stripeCustomerId,
    requestKey: seed.requestId,
    scheduleId: schedule.id,
    subscriptionId: seed.subscriptionId,
    releasedSubscriptionId: null,
    operationId: seed.operationId,
    planVersionId: version.id,
    metadataRequestId: seed.requestId,
  } as const satisfies Extract<WebhookProcessingInput, { kind: "schedule" }>;
  return { seed, schedule, source, httpClient, input, invoices, createRequestId };
});

const consume = Effect.fnUntraced(function* (
  db: JazzDb,
  fixture: Effect.Success<ReturnType<typeof seedSchedule>>,
  input: Extract<WebhookProcessingInput, { kind: "schedule" }> = fixture.input,
) {
  const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
  const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
  assert.isNotNull(claim);
  return yield* consumeScheduleNotification(
    {
      db,
      tables: app,
      apiKey: "unused-local-key",
      stripeConfig: { httpClient: fixture.httpClient },
    },
    claim!,
  ).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        assert(fixture.source.requests.every((request) => request.method === "GET"));
      }),
    ),
  );
});

const billingFacts = (db: JazzDb) =>
  billingState(db).pipe(Effect.map(({ webhookEvents: _events, ...state }) => state));

const seedResume = (
  db: JazzDb,
  fixture: Effect.Success<ReturnType<typeof seedSchedule>>,
  evidence = "consistent",
) =>
  db.serializableTransaction((tx) =>
    tx.insert(app.synza_stripe_subscription, {
      customerId: fixture.seed.customerRowId,
      planVersionId: fixture.seed.paidVersionId,
      requestedTransition: "resume",
      capturedIntent: {
        planId: "paid",
        successUrl: "https://example.test/success",
        cancelUrl: "https://example.test/cancel",
      },
      outcome: "accepted",
      outcomeRecordedAt: new Date(scheduledAt),
      sourceAssignmentId: fixture.seed.sourceAssignmentId,
      resultAssignmentId: fixture.seed.sourceAssignmentId,
      sourceSubscriptionId: fixture.seed.subscriptionId,
      subscriptionId: fixture.seed.subscriptionId,
      appliedSubscriptionItemId:
        evidence === "item" ? "si_conflicting" : fixture.seed.subscriptionItemId,
      appliedPriceId: evidence === "price" ? "price_conflicting" : fixture.seed.stripePriceId,
      recordedAt: new Date(scheduledAt),
      updatedAt: new Date(scheduledAt),
    }),
  );

// @lat: [[stripe#Subscription operations]]
// Jazz memory and a read-only Stripe HTTP double. No live provider guarantee.
describe("Schedule notification acceptance", () => {
  it.effect(
    "processes a signed active schedule receipt after SQLite reopen without manual dispatch",
    () =>
      Effect.gen(function* () {
        const directory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "synza-schedule-receipt-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
        const open = Effect.fnUntraced(function* () {
          const backend = yield* Effect.acquireRelease(
            Effect.sync(() =>
              createJazz({ app, permissions, store: sqlite({ path: directory, blobs: "sqlite" }) }),
            ),
            (value) => Effect.promise(() => value.close()),
          );
          yield* Effect.promise(() => backend.ready());
          return Jazz.fromDb(backend.db);
        });
        const signingSecret = "whsec_schedule_runtime_fixture";
        const retained = yield* Effect.scoped(
          Effect.gen(function* () {
            const db = yield* open();
            const fixture = yield* seedSchedule(db);
            const ingress = makeStripeWebhookIngress({
              db,
              tables: app,
              apiKey: "unused-local-key",
              signingSecret,
              destination: { accountId: "acct_local", livemode: false },
              stripeConfig: { httpClient: fixture.httpClient },
            });
            const payload = JSON.stringify({
              id: fixture.input.eventId,
              object: "event",
              type: "subscription_schedule.updated",
              api_version: stripeApiVersion,
              livemode: false,
              request: { id: "req_schedule_fixture", idempotency_key: fixture.seed.requestId },
              data: { object: { ...fixture.schedule, object: "subscription_schedule" } },
            });
            const response = yield* ingress(
              new Request("https://app.example/synza/webhook", {
                method: "POST",
                body: payload,
                headers: {
                  "stripe-signature": Stripe.webhooks.generateTestHeaderString({
                    payload,
                    secret: signingSecret,
                  }),
                },
              }),
            );
            assert.strictEqual(response.status, 200);
            const before = yield* billingState(db);
            assert.strictEqual(before.webhookEvents[0]?.status, "pending");
            assert.deepInclude(before.webhookEvents[0]!, fixture.input);
            assert.isEmpty(fixture.source.requests);
            return { fixture, before };
          }),
        );
        const db = yield* open();
        assert.deepStrictEqual(yield* billingState(db), retained.before);
        yield* startStripeBilling({
          db,
          tables: app,
          apiKey: "unused-local-key",
          signingSecret,
          stripeConfig: { httpClient: retained.fixture.httpClient },
          returnUrlBase: "https://app.example",
          approvedReturnOrigins: ["https://app.example"],
        });
        yield* Stream.runHead(
          db
            .stream(
              app.synza_stripe_webhook_event.where({
                eventId: retained.fixture.input.eventId,
              }),
            )
            .pipe(
              Stream.filter(
                (rows) => rows[0]?.status === "processed" || rows[0]?.status === "blocked",
              ),
            ),
        );
        const after = yield* billingState(db);
        const beforeReceipt = retained.before.webhookEvents[0]!;
        const receipt = after.webhookEvents[0]!;
        assert.strictEqual(receipt.status, "processed");
        assert.strictEqual(receipt.id, beforeReceipt.id);
        assert.strictEqual(receipt.eventId, beforeReceipt.eventId);
        assertCompactedWebhookWork(receipt);
        assert.deepStrictEqual(receipt.receivedAt, beforeReceipt.receivedAt);
        assert.deepStrictEqual(receipt.recordedAt, beforeReceipt.recordedAt);
        assert.strictEqual(receipt.attemptCount, 1);
        assert.deepStrictEqual(
          { ...after, webhookEvents: retained.before.webhookEvents },
          retained.before,
        );
        assert(retained.fixture.source.requests.every((request) => request.method === "GET"));
      }),
  );

  it.effect("completes configured active observations without activation or billing changes", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const fixture = yield* seedSchedule(db);
      const before = yield* billingFacts(db);
      assert.deepStrictEqual(yield* consume(db, fixture), { changed: false });
      assert.deepStrictEqual(yield* billingFacts(db), before);
      assert.strictEqual((yield* db.all(app.synza_stripe_webhook_event))[0]?.status, "processed");
      assert(fixture.source.requests.every((request) => request.method === "GET"));
    }),
  );

  it.effect("blocks external phase changes without repairing or importing them", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const fixture = yield* seedSchedule(db);
      fixture.schedule.phases[1]!.items[0]!.price = "price_external";
      const before = yield* billingFacts(db);
      const error = yield* Effect.flip(consume(db, fixture));
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingFacts(db), before);
    }),
  );

  // @lat: [[subscriptions#Same-Plan resume]]
  it.effect.each(["consistent", "termination", "item", "price"] as const)(
    "checks %s source evidence after an accepted resume",
    (evidence) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        yield* seedResume(db, fixture, evidence);
        if (evidence === "termination") {
          fixture.schedule.status = "canceled";
          fixture.schedule.subscription = null;
          fixture.schedule.canceled_at = scheduledAt / 1000;
          fixture.source.subscription.status = "canceled";
          fixture.source.subscription.schedule = null;
          fixture.source.subscription.ended_at = scheduledAt / 1000;
          assert.deepStrictEqual(
            yield* consume(db, fixture, {
              ...fixture.input,
              type: "subscription_schedule.canceled",
              subscriptionId: null,
            }),
            { changed: true },
          );
          const after = yield* billingFacts(db);
          const linked = after.stripeSubscriptions.filter(
            (row) => row.resultAssignmentId === fixture.seed.sourceAssignmentId,
          );
          assert.lengthOf(linked, 2);
          for (const row of linked) {
            assert.strictEqual(row.status, "canceled");
            assert.isNull(row.subscriptionScheduleId);
            assert.strictEqual(row.outcome, "accepted");
          }
          assert.strictEqual(
            after.subscriptions.find((row) => row.id === fixture.seed.sourceAssignmentId)!.phase,
            "ended",
          );
          assert.strictEqual(
            after.subscriptions.find((row) => row.id === fixture.seed.targetAssignmentId)!.phase,
            "ended",
          );
          return;
        }
        const before = yield* billingFacts(db);
        if (evidence === "consistent") {
          assert.deepStrictEqual(yield* consume(db, fixture), { changed: false });
          assert.strictEqual(
            (yield* db.all(app.synza_stripe_webhook_event))[0]?.status,
            "processed",
          );
        } else {
          assert.strictEqual((yield* Effect.flip(consume(db, fixture))).code, "OUTCOME_UNKNOWN");
        }
        assert.deepStrictEqual(yield* billingFacts(db), before);
      }),
  );

  it.effect(
    "retires only an unactivated pre-boundary release and preserves scheduled purchase replay",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        fixture.schedule.status = "released";
        fixture.schedule.subscription = null;
        fixture.schedule.released_subscription = fixture.seed.subscriptionId;
        fixture.schedule.released_at = scheduledAt / 1000;
        fixture.source.subscription.schedule = null;
        const result = yield* consume(db, fixture, {
          ...fixture.input,
          requestKey: null,
          type: "subscription_schedule.released",
          subscriptionId: null,
          releasedSubscriptionId: fixture.seed.subscriptionId,
        });
        assert.deepStrictEqual(result, { changed: true });
        const target = (yield* db.all(
          app.synza_subscriptions.where({ id: fixture.seed.targetAssignmentId }),
        ))[0]!;
        const source = (yield* db.all(
          app.synza_subscriptions.where({ id: fixture.seed.sourceAssignmentId }),
        ))[0]!;
        assert.strictEqual(target.phase, "ended");
        assert.isNull(target.activationAcceptedAt);
        assert.strictEqual(source.phase, "assigned");
        assert.isNull(source.endedAt);
        assert.strictEqual(
          (yield* db.all(app.synza_stripe_subscription.where({ id: fixture.seed.operationId })))[0]
            ?.outcome,
          "scheduled",
        );
      }),
  );

  it.effect("preserves blocked intent when an invoice remains unresolved", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const fixture = yield* seedSchedule(db);
      fixture.schedule.status = "released";
      fixture.schedule.subscription = null;
      fixture.schedule.released_subscription = fixture.seed.subscriptionId;
      fixture.schedule.released_at = scheduledAt / 1000;
      fixture.source.subscription.schedule = null;
      fixture.invoices.push({ id: "in_unresolved", status: "open" });
      const before = yield* billingFacts(db);
      assert.strictEqual((yield* Effect.flip(consume(db, fixture))).code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingFacts(db), before);
    }),
  );

  it.effect.each(["matching", "wrong type", "wrong request"] as const)(
    "binds unconfigured creation only to its original creation event: %s",
    (evidence) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        const operations = yield* db.all(
          app.synza_stripe_subscription.where({ id: fixture.seed.operationId }),
        );
        const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
          operations[0]!.retainedRequests,
        );
        const original = requests[0];
        assert.isDefined(original);
        const {
          observedResourceId: _resourceId,
          ownedEmptyMetadataKeys,
          ...createRequest
        } = original!;
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_stripe_subscription, fixture.seed.operationId, {
            retainedRequests: [
              {
                ...createRequest,
                outcome: "unresolved",
                ...(ownedEmptyMetadataKeys
                  ? { ownedEmptyMetadataKeys: [...ownedEmptyMetadataKeys] }
                  : {}),
              },
            ],
            subscriptionScheduleId: null,
            resultAssignmentId: null,
            outcome: "unresolved",
          }),
        );
        fixture.schedule.phases.splice(1);
        fixture.schedule.metadata = {} as typeof fixture.schedule.metadata;
        const before = yield* billingFacts(db);
        const input = {
          ...fixture.input,
          requestKey:
            evidence === "wrong request" ? fixture.seed.requestId : fixture.createRequestId,
          type:
            evidence === "wrong type"
              ? ("subscription_schedule.updated" as const)
              : ("subscription_schedule.created" as const),
          operationId: evidence === "wrong request" ? fixture.seed.operationId : null,
          planVersionId: null,
          metadataRequestId: null,
        };
        if (evidence !== "matching") {
          assert.strictEqual(
            (yield* Effect.flip(consume(db, fixture, input))).code,
            "OUTCOME_UNKNOWN",
          );
          assert.deepStrictEqual(yield* billingFacts(db), before);
          const receipt = (yield* db.all(app.synza_stripe_webhook_event))[0]!;
          assert.strictEqual(receipt.eventId, input.eventId);
          assert.notStrictEqual(receipt.status, "processed");
          return;
        }
        assert.deepStrictEqual(yield* consume(db, fixture, input), { changed: false });
        const after = yield* billingFacts(db);
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        const operation = after.stripeSubscriptions.find(
          (row) => row.id === fixture.seed.operationId,
        )!;
        assert.strictEqual(operation.outcome, "unresolved");
        const retained = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
          operation.retainedRequests,
        );
        assert.strictEqual(retained[0]?.outcome, "verifiedResult");
        assert.strictEqual(retained[0]?.observedResourceId, "sched_local");
      }),
  );

  it.effect.each(["matching", "wrong request"] as const)(
    "preserves original creation request correlation after configuration: %s",
    (evidence) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        const before = yield* billingFacts(db);
        const input = {
          ...fixture.input,
          type: "subscription_schedule.created" as const,
          requestKey: evidence === "matching" ? fixture.createRequestId : fixture.seed.requestId,
        };
        if (evidence === "wrong request") {
          assert.strictEqual(
            (yield* Effect.flip(consume(db, fixture, input))).code,
            "OUTCOME_UNKNOWN",
          );
        } else {
          assert.deepStrictEqual(yield* consume(db, fixture, input), { changed: false });
        }
        assert.deepStrictEqual(yield* billingFacts(db), before);
        const receipt = (yield* db.all(app.synza_stripe_webhook_event))[0]!;
        assert.strictEqual(receipt.eventId, input.eventId);
        if (evidence === "matching") assert.strictEqual(receipt.status, "processed");
        else assert.notStrictEqual(receipt.status, "processed");
      }),
  );

  it.effect.each(["completed", "released", "canceled"] as const)(
    "does not regress accepted activation when a configured schedule becomes %s",
    (status) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        yield* billingTransaction(db, (tx) =>
          activateScheduledAssignment(tx, app, {
            customerRowId: fixture.seed.customerRowId,
            assignmentId: fixture.seed.targetAssignmentId,
            now: new Date(scheduledAt),
            verifiedCoverage: {
              startsAt: new Date(boundary),
              endsAt: new Date(fixture.schedule.phases[1]!.end_date * 1000),
              verifiedAt: new Date(scheduledAt),
            },
          }),
        );
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_stripe_subscription, fixture.seed.operationId, {
            outcome: "accepted",
          }),
        );
        fixture.schedule.status = status;
        const terminalAt = fixture.schedule.phases[1]!.end_date;
        if (status === "completed") fixture.schedule.completed_at = terminalAt;
        if (status === "released") {
          fixture.schedule.released_at = terminalAt;
          fixture.schedule.subscription = null;
          fixture.schedule.released_subscription = fixture.seed.subscriptionId;
        }
        if (status === "canceled") fixture.schedule.canceled_at = terminalAt;
        yield* TestClock.setTime(terminalAt * 1000);
        const before = yield* billingFacts(db);
        assert.deepStrictEqual(
          yield* consume(db, fixture, {
            ...fixture.input,
            type:
              status === "completed"
                ? "subscription_schedule.completed"
                : status === "released"
                  ? "subscription_schedule.released"
                  : "subscription_schedule.canceled",
            subscriptionId: fixture.schedule.subscription,
            releasedSubscriptionId: fixture.schedule.released_subscription,
          }),
          { changed: false },
        );
        assert.deepStrictEqual(yield* billingFacts(db), before);
      }),
  );

  it.effect(
    "preserves unactivated intent after a late release cannot exclude target application",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        fixture.schedule.status = "released";
        fixture.schedule.subscription = null;
        fixture.schedule.released_subscription = fixture.seed.subscriptionId;
        fixture.schedule.released_at = boundary / 1000;
        const before = yield* billingFacts(db);
        assert.strictEqual((yield* Effect.flip(consume(db, fixture))).code, "OUTCOME_UNKNOWN");
        assert.deepStrictEqual(yield* billingFacts(db), before);
      }),
  );

  // @lat: [[subscriptions#External schedule closure]]
  it.effect(
    "retires a delayed canceled target without restoring its already terminated source",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        fixture.schedule.status = "canceled";
        fixture.schedule.subscription = null;
        fixture.schedule.canceled_at = scheduledAt / 1000;
        fixture.source.subscription.status = "canceled";
        fixture.source.subscription.schedule = null;
        fixture.source.subscription.ended_at = scheduledAt / 1000;
        yield* billingTransaction(db, (tx) =>
          terminateAssignment(tx, app, {
            customerRowId: fixture.seed.customerRowId,
            assignmentId: fixture.seed.sourceAssignmentId,
            terminatedAt: new Date(scheduledAt),
            verifiedAt: new Date(scheduledAt),
            now: new Date(scheduledAt),
          }),
        );
        yield* TestClock.setTime(boundary + 1000);
        const before = yield* billingFacts(db);
        assert.deepStrictEqual(
          yield* consume(db, fixture, {
            ...fixture.input,
            type: "subscription_schedule.canceled",
            subscriptionId: null,
          }),
          { changed: true },
        );
        const after = yield* billingFacts(db);
        assert.strictEqual(
          after.subscriptions.find((row) => row.id === fixture.seed.targetAssignmentId)!.phase,
          "ended",
        );
        assert.deepStrictEqual(
          after.subscriptions.find((row) => row.id === fixture.seed.sourceAssignmentId),
          before.subscriptions.find((row) => row.id === fixture.seed.sourceAssignmentId),
        );
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
      }),
  );

  it.effect.each(["active", "released"] as const)(
    "reconciles a signed stale schedule snapshot against verified %s configuration",
    (status) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        const snapshot = structuredClone(fixture.schedule);
        snapshot.phases[1]!.items[0]!.price = "price_stale";
        snapshot.status = "canceled";
        snapshot.end_behavior = "cancel";
        snapshot.canceled_at = scheduledAt / 1000 - 1;
        snapshot.released_at = scheduledAt / 1000 - 2;
        snapshot.completed_at = scheduledAt / 1000 - 3;
        if (status === "released") {
          fixture.schedule.status = "released";
          fixture.schedule.subscription = null;
          fixture.schedule.released_subscription = fixture.seed.subscriptionId;
          fixture.schedule.released_at = scheduledAt / 1000;
          fixture.source.subscription.schedule = null;
          snapshot.subscription = null;
          snapshot.released_subscription = fixture.seed.subscriptionId;
        }
        const signingSecret = "whsec_stale_schedule";
        const payload = JSON.stringify({
          id: "evt_stale_schedule",
          object: "event",
          type:
            status === "active"
              ? "subscription_schedule.updated"
              : "subscription_schedule.released",
          api_version: stripeApiVersion,
          livemode: false,
          request: { idempotency_key: fixture.seed.requestId },
          data: { object: { ...snapshot, object: "subscription_schedule" } },
        });
        const ingress = makeStripeWebhookIngress({
          db,
          tables: app,
          apiKey: "unused-local-key",
          signingSecret,
          destination: { accountId: "acct_local", livemode: false },
          stripeConfig: { httpClient: fixture.httpClient },
        });
        assert.strictEqual(
          (yield* ingress(
            new Request("https://example.test/webhook", {
              method: "POST",
              body: payload,
              headers: {
                "stripe-signature": Stripe.webhooks.generateTestHeaderString({
                  payload,
                  secret: signingSecret,
                }),
              },
            }),
          )).status,
          200,
        );
        const event = (yield* db.all(app.synza_stripe_webhook_event))[0]!;
        assert.strictEqual(event.scheduleId, fixture.schedule.id);
        assert.strictEqual(event.operationId, fixture.seed.operationId);
        const claim = (yield* claimWebhookEvent({ db, tables: app }, { eventRowId: event.id }))!;
        const before = yield* billingFacts(db);
        let notifications = 0;
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: fixture.httpClient },
          on: {
            "customer.updated": () => {
              notifications++;
            },
          },
        };
        assert.deepStrictEqual(yield* consumeScheduleNotification(options, claim), {
          changed: status === "released",
        });
        const after = yield* billingFacts(db);
        assert.deepStrictEqual(
          after.subscriptions.find((row) => row.id === fixture.seed.sourceAssignmentId),
          before.subscriptions.find((row) => row.id === fixture.seed.sourceAssignmentId),
        );
        assert.strictEqual(
          after.subscriptions.find((row) => row.id === fixture.seed.targetAssignmentId)!.phase,
          status === "released" ? "ended" : "scheduled",
        );
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === fixture.seed.operationId)!.outcome,
          "scheduled",
        );
        assert.strictEqual((yield* db.all(app.synza_stripe_webhook_event))[0]!.status, "processed");
        assert.strictEqual(notifications, status === "released" ? 1 : 0);
        const requests = fixture.source.requests.length;
        assert.deepStrictEqual(yield* consumeScheduleNotification(options, claim), {
          changed: false,
        });
        assert.strictEqual(fixture.source.requests.length, requests);
        assert.strictEqual(notifications, status === "released" ? 1 : 0);
        assert(fixture.source.requests.every((request) => request.method === "GET"));
      }),
  );

  // @lat: [[storage#Jazz transaction acceptance]]
  it.effect(
    "preserves accepted retirement after a lost completion verdict and replays the same receipt",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        fixture.schedule.status = "released";
        fixture.schedule.subscription = null;
        fixture.schedule.released_subscription = fixture.seed.subscriptionId;
        fixture.schedule.released_at = scheduledAt / 1000;
        fixture.source.subscription.schedule = null;
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, fixture.input);
        const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
        assert.isNotNull(claim);
        const uncertain: JazzDb = {
          ...db,
          serializableTransaction: (body) => {
            let completion = false;
            return db
              .serializableTransaction((tx) =>
                body({
                  ...tx,
                  update: Effect.fnUntraced(function* (table, id, data, options) {
                    yield* tx.update(table, id, data, options);
                    if (
                      id === receipt.eventRowId &&
                      "status" in data &&
                      data.status === "processed"
                    )
                      completion = true;
                  }),
                }),
              )
              .pipe(
                Effect.filterOrFail(
                  () => !completion,
                  () =>
                    new JazzError({
                      operation: "serializableTransaction",
                      cause: "Injected lost verdict after commit.",
                    }),
                ),
              );
          },
        };
        const options = {
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: fixture.httpClient },
        };
        assert.strictEqual(
          (yield* Effect.flip(consumeScheduleNotification({ ...options, db: uncertain }, claim!)))
            .code,
          "OUTCOME_UNKNOWN",
        );
        const accepted = yield* billingState(db);
        assert.strictEqual(
          accepted.subscriptions.find((row) => row.id === fixture.seed.targetAssignmentId)!.phase,
          "ended",
        );
        assert.strictEqual(accepted.webhookEvents[0]!.status, "processed");
        const reads = fixture.source.requests.length;
        assert.deepStrictEqual(yield* consumeScheduleNotification({ ...options, db }, claim!), {
          changed: false,
        });
        assert.deepStrictEqual(yield* billingState(db), accepted);
        assert.strictEqual(fixture.source.requests.length, reads);
      }),
  );

  // @lat: [[storage#Jazz transaction acceptance]]
  it.effect.each(["writeFailure", "serializationConflict"] as const)(
    "rolls back staged retirement and completion after %s and retries the original claim",
    (failure) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        fixture.schedule.status = "released";
        fixture.schedule.subscription = null;
        fixture.schedule.released_subscription = fixture.seed.subscriptionId;
        fixture.schedule.released_at = scheduledAt / 1000;
        fixture.source.subscription.schedule = null;
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, fixture.input);
        const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
        assert.isNotNull(claim);
        const before = yield* billingState(db);
        let injected = false;
        let readsAtConflict: number | undefined;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db
              .serializableTransaction((tx) =>
                Effect.gen(function* () {
                  let completionStaged = false;
                  const result = yield* body({
                    ...tx,
                    update: Effect.fnUntraced(function* (table, id, data, options) {
                      yield* tx.update(table, id, data, options);
                      if (
                        !injected &&
                        id === receipt.eventRowId &&
                        "status" in data &&
                        data.status === "processed"
                      ) {
                        if (failure === "serializationConflict") {
                          completionStaged = true;
                          return;
                        }
                        injected = true;
                        return yield* new JazzError({
                          operation: "update",
                          cause: "Injected completion write failure.",
                        });
                      }
                    }),
                  });
                  if (completionStaged) {
                    injected = true;
                    readsAtConflict = fixture.source.requests.length;
                    return yield* new JazzWriteRejected({
                      transactionId: "injected-schedule-conflict",
                      code: "serialization_conflict",
                      reason: "Injected conflict after retirement and receipt staging.",
                    });
                  }
                  return result;
                }),
              )
              .pipe(
                Effect.tapError(() =>
                  billingState(db).pipe(
                    Effect.tap((state) => Effect.sync(() => assert.deepStrictEqual(state, before))),
                  ),
                ),
              ),
        };
        let notifications = 0;
        const options = {
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: fixture.httpClient },
          on: {
            "customer.updated": () => {
              notifications++;
            },
          },
        };
        if (failure === "writeFailure") {
          yield* Effect.flip(consumeScheduleNotification({ ...options, db: failing }, claim!));
          assert.deepStrictEqual(yield* billingState(db), before);
          assert.strictEqual(notifications, 0);
          assert.deepStrictEqual(yield* consumeScheduleNotification({ ...options, db }, claim!), {
            changed: true,
          });
        } else {
          assert.deepStrictEqual(
            yield* consumeScheduleNotification({ ...options, db: failing }, claim!),
            { changed: true },
          );
          assert.isDefined(readsAtConflict);
          assert.strictEqual(fixture.source.requests.length, readsAtConflict);
        }
        const accepted = yield* billingState(db);
        assert.strictEqual(accepted.webhookEvents[0]!.id, receipt.eventRowId);
        assert.strictEqual(accepted.webhookEvents[0]!.status, "processed");
        assert.strictEqual(accepted.webhookEvents[0]!.eventId, fixture.input.eventId);
        assert.strictEqual(
          accepted.webhookEvents[0]!.attemptCount,
          before.webhookEvents[0]!.attemptCount,
        );
        assert.strictEqual(
          accepted.subscriptions.find((row) => row.id === fixture.seed.targetAssignmentId)!.phase,
          "ended",
        );
        assert.strictEqual(notifications, 1);
        assert(fixture.source.requests.every((request) => request.method === "GET"));
      }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect.each(["request", "linkedSource", "reorderedJson"] as const)(
    "rechecks %s evidence while provider verification is in flight",
    (evidence) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        if (evidence === "linkedSource") yield* seedResume(db, fixture);
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, fixture.input);
        const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
        assert.isNotNull(claim);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "paused-schedule-read",
          makeRequest: async (...args) => {
            const response = await fixture.httpClient.makeRequest(...args);
            if (
              new URL(args[2], "https://stripe.invalid").pathname ===
              "/v1/subscription_schedules/sched_local"
            )
              await run(
                Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
              );
            return response;
          },
        };
        const worker = yield* Effect.forkChild(
          consumeScheduleNotification(
            {
              db,
              tables: app,
              apiKey: "unused-local-key",
              stripeConfig: { httpClient },
            },
            claim!,
          ).pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result })),
        );
        yield* Deferred.await(entered);
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            if (evidence === "reorderedJson") {
              yield* tx.update(app.synza_stripe_subscription, fixture.seed.operationId, {
                capturedIntent: {
                  cancelUrl: "https://example.test/cancel",
                  successUrl: "https://example.test/success",
                  planId: "lower",
                },
              });
              return;
            }
            if (evidence === "linkedSource") {
              const linked = yield* tx.all(
                app.synza_stripe_subscription
                  .where({
                    resultAssignmentId: fixture.seed.sourceAssignmentId,
                  })
                  .orderBy("id"),
              );
              const resume = linked.find((operation) => operation.requestedTransition === "resume");
              assert.isDefined(resume);
              yield* tx.update(app.synza_stripe_subscription, resume!.id, {
                appliedPriceId: "price_conflicting",
              });
              return;
            }
            const rows = yield* tx.all(
              app.synza_stripe_subscription.where({ id: fixture.seed.operationId }),
            );
            const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
              rows[0]!.retainedRequests,
            );
            yield* tx.update(app.synza_stripe_subscription, fixture.seed.operationId, {
              retainedRequests: requests.map(({ ownedEmptyMetadataKeys, ...request }) => ({
                ...request,
                ...(request.requestId === fixture.seed.requestId
                  ? { parameters: { ...request.parameters, end_behavior: "cancel" } }
                  : {}),
                ...(ownedEmptyMetadataKeys
                  ? { ownedEmptyMetadataKeys: [...ownedEmptyMetadataKeys] }
                  : {}),
              })),
            });
          }),
        );
        const changed = yield* billingState(db);
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(worker);
        if (evidence === "reorderedJson") {
          assert.deepStrictEqual(result, { changed: false });
          const { webhookEvents: _events, ...changedFacts } = changed;
          assert.deepStrictEqual(yield* billingFacts(db), changedFacts);
          assert.strictEqual((yield* billingState(db)).webhookEvents[0]!.status, "processed");
          return;
        }
        assert("code" in result);
        // Changed source observations invalidate preparation; conflicting requests remain unknown.
        assert.strictEqual(
          result.code,
          evidence === "linkedSource" ? "CONFLICT" : "OUTCOME_UNKNOWN",
        );
        assert.deepStrictEqual(yield* billingState(db), changed);
        assert.strictEqual(changed.webhookEvents[0]!.claimId, claim!.claimId);
        assert.strictEqual(changed.webhookEvents[0]!.status, "processing");
        assert(fixture.source.requests.every((request) => request.method === "GET"));
      }),
  );

  it.effect.each(["subscription_schedule.canceled", "subscription_schedule.aborted"] as const)(
    "verifies source termination separately for %s and retires an unapplied target",
    (type) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        fixture.schedule.status = "canceled";
        fixture.schedule.subscription = null;
        fixture.schedule.canceled_at = scheduledAt / 1000;
        fixture.source.subscription.status = "canceled";
        fixture.source.subscription.schedule = null;
        fixture.source.subscription.ended_at = scheduledAt / 1000;
        const result = yield* consume(db, fixture, {
          ...fixture.input,
          type,
          subscriptionId: null,
        });
        assert.deepStrictEqual(result, { changed: true });
        const target = (yield* db.all(
          app.synza_subscriptions.where({ id: fixture.seed.targetAssignmentId }),
        ))[0]!;
        const source = (yield* db.all(
          app.synza_subscriptions.where({ id: fixture.seed.sourceAssignmentId }),
        ))[0]!;
        assert.strictEqual(target.phase, "ended");
        assert.isNull(target.activationAcceptedAt);
        assert.strictEqual(source.phase, "ended");
        assert.strictEqual(source.endedAt?.getTime(), scheduledAt);
        assert.strictEqual(
          (yield* db.all(app.synza_stripe_subscription.where({ id: fixture.seed.operationId })))[0]
            ?.outcome,
          "scheduled",
        );
      }),
  );

  it.effect(
    "accepts source termination but preserves target intent when abort payment evidence is unresolved",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        fixture.schedule.status = "canceled";
        fixture.schedule.subscription = null;
        fixture.schedule.canceled_at = scheduledAt / 1000;
        fixture.source.subscription.status = "canceled";
        fixture.source.subscription.schedule = null;
        fixture.source.subscription.ended_at = scheduledAt / 1000;
        fixture.invoices.push({ id: "in_unresolved", status: "open" });
        assert.deepStrictEqual(
          yield* consume(db, fixture, {
            ...fixture.input,
            type: "subscription_schedule.aborted",
            subscriptionId: null,
          }),
          { changed: true },
        );
        const target = (yield* db.all(
          app.synza_subscriptions.where({ id: fixture.seed.targetAssignmentId }),
        ))[0]!;
        const source = (yield* db.all(
          app.synza_subscriptions.where({ id: fixture.seed.sourceAssignmentId }),
        ))[0]!;
        assert.strictEqual(target.phase, "scheduled");
        assert.isNull(target.activationAcceptedAt);
        assert.strictEqual(source.phase, "ended");
        assert.strictEqual(
          (yield* db.all(app.synza_stripe_subscription.where({ id: fixture.seed.operationId })))[0]!
            .outcomeReason,
          "schedule_closure_unverified",
        );
      }),
  );

  it.effect("does not infer source termination from a canceled schedule alone", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const fixture = yield* seedSchedule(db);
      fixture.schedule.status = "canceled";
      fixture.schedule.subscription = null;
      fixture.schedule.canceled_at = scheduledAt / 1000;
      fixture.source.subscription.schedule = null;
      const before = yield* billingFacts(db);
      assert.strictEqual(
        (yield* Effect.flip(
          consume(db, fixture, {
            ...fixture.input,
            type: "subscription_schedule.canceled",
            subscriptionId: null,
          }),
        )).code,
        "OUTCOME_UNKNOWN",
      );
      assert.deepStrictEqual(yield* billingFacts(db), before);
    }),
  );

  // @lat: [[subscriptions#External schedule closure]]
  it.effect("accepts verified termination when target invoice verification fails", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const fixture = yield* seedSchedule(db);
      fixture.schedule.status = "canceled";
      fixture.schedule.subscription = null;
      fixture.schedule.canceled_at = scheduledAt / 1000;
      fixture.source.subscription.status = "canceled";
      fixture.source.subscription.schedule = null;
      fixture.source.subscription.ended_at = scheduledAt / 1000;
      const receipt = yield* receiveWebhookEvent(
        { db, tables: app },
        {
          ...fixture.input,
          type: "subscription_schedule.aborted",
          subscriptionId: null,
        },
      );
      const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
      assert.isNotNull(claim);
      const httpClient: Stripe.HttpClient = {
        getClientName: () => "failed-invoice-read",
        makeRequest: async (...args) => {
          if (new URL(args[2], "https://stripe.invalid").pathname === "/v1/invoices")
            throw new Error("Injected invoice read failure.");
          return fixture.httpClient.makeRequest(...args);
        },
      };
      assert.deepStrictEqual(
        yield* consumeScheduleNotification(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient },
          },
          claim!,
        ),
        { changed: true },
      );
      const after = yield* billingState(db);
      assert.strictEqual(
        after.subscriptions.find((row) => row.id === fixture.seed.sourceAssignmentId)!.phase,
        "ended",
      );
      assert.strictEqual(
        after.subscriptions.find((row) => row.id === fixture.seed.targetAssignmentId)!.phase,
        "scheduled",
      );
      assert.strictEqual(
        after.stripeSubscriptions.find((row) => row.id === fixture.seed.operationId)!.outcomeReason,
        "schedule_closure_unverified",
      );
      assert.strictEqual(after.webhookEvents[0]!.status, "processed");
    }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect(
    "classifies malformed provider phases as missing evidence without billing changes",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, fixture.input);
        const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
        assert.isNotNull(claim);
        const before = yield* billingState(db);
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "malformed-schedule-read",
          makeRequest: async (...args) => {
            const response = await fixture.httpClient.makeRequest(...args);
            if (
              new URL(args[2], "https://stripe.invalid").pathname !==
              "/v1/subscription_schedules/sched_local"
            )
              return response;
            const malformed = { ...fixture.schedule, phases: null };
            return { ...response, toJSON: async () => malformed, getRawResponse: () => malformed };
          },
        };
        const error = yield* Effect.flip(
          consumeScheduleNotification(
            {
              db,
              tables: app,
              apiKey: "unused-local-key",
              stripeConfig: { httpClient },
            },
            claim!,
          ),
        );
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.deepStrictEqual(yield* billingState(db), before);
      }),
  );

  it.effect("accepts schedule evidence while an unrelated catalog version is published", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const fixture = yield* seedSchedule(db);
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, fixture.input);
      const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
      assert.isNotNull(claim);
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      let changed: Effect.Success<ReturnType<typeof billingState>> | undefined;
      const httpClient: Stripe.HttpClient = {
        getClientName: () => "concurrent-catalog-read",
        makeRequest: async (...args) => {
          const response = await fixture.httpClient.makeRequest(...args);
          if (
            new URL(args[2], "https://stripe.invalid").pathname ===
            "/v1/subscription_schedules/sched_local"
          ) {
            await run(
              retainCatalogVersions(db, app, { plans: [plan({ id: "unrelated", includes: [] })] }),
            );
            changed = await run(billingState(db));
          }
          return response;
        },
      };
      assert.deepStrictEqual(
        yield* consumeScheduleNotification(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient },
          },
          claim!,
        ),
        { changed: false },
      );
      assert.isDefined(changed);
      const after = yield* billingState(db);
      assert.deepStrictEqual({ ...after, webhookEvents: changed!.webhookEvents }, changed);
      assert.strictEqual(after.webhookEvents[0]!.status, "processed");
      assert(after.products.some((row) => row.planId === "unrelated"));
    }),
  );

  it.effect.each(["unchanged", "changedSuccessor"] as const)(
    "preserves newer future intent for a superseded receipt with %s evidence",
    (evidence) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const fixture = yield* seedSchedule(db);
        const newer = yield* billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            yield* clearFutureAssignment(tx, app, {
              customerRowId: fixture.seed.customerRowId,
              sourceAssignmentId: fixture.seed.sourceAssignmentId,
              futureAssignmentId: fixture.seed.targetAssignmentId,
              now: new Date(scheduledAt),
            });
            const assignmentId = yield* scheduleAssignment(tx, app, {
              customerRowId: fixture.seed.customerRowId,
              sourceAssignmentId: fixture.seed.sourceAssignmentId,
              planVersionId: fixture.input.planVersionId,
              now: new Date(scheduledAt),
              scheduledFor: new Date(boundary),
            });
            const operation = yield* tx.insert(app.synza_stripe_subscription, {
              customerId: fixture.seed.customerRowId,
              planVersionId: fixture.input.planVersionId,
              requestedTransition: "selectPlan",
              capturedIntent: {
                planId: "lower",
                successUrl: "https://example.test/success",
                cancelUrl: "https://example.test/cancel",
              },
              outcome: "scheduled",
              outcomeRecordedAt: new Date(scheduledAt),
              sourceAssignmentId: fixture.seed.sourceAssignmentId,
              resultAssignmentId: assignmentId,
              sourceSubscriptionId: fixture.seed.subscriptionId,
              subscriptionScheduleId: "sched_local",
              recordedAt: new Date(scheduledAt),
              updatedAt: new Date(scheduledAt),
            });
            const metadata = {
              synza_operation_id: operation.id,
              synza_plan_version_id: fixture.input.planVersionId,
              synza_request_id: "10000000-0000-4000-8000-000000000002",
              synza_transition_step: "updateSchedule",
            };
            yield* tx.update(app.synza_stripe_subscription, operation.id, {
              retainedRequests: [
                {
                  requestId: metadata.synza_request_id,
                  outcome: "verifiedResult",
                  accountId: "acct_local",
                  livemode: false,
                  method: "POST",
                  route: "/v1/subscription_schedules/sched_local",
                  targetResourceId: "sched_local",
                  observedResourceId: "sched_local",
                  apiVersion: stripeApiVersion,
                  firstAttemptAt: new Date(scheduledAt).toISOString(),
                  senderFinishedAt: new Date(scheduledAt).toISOString(),
                  parameters: {
                    end_behavior: "release",
                    proration_behavior: "none",
                    metadata,
                    phases: [
                      {
                        start_date: sourceStartsAt / 1000,
                        end_date: boundary / 1000,
                        items: [{ price: fixture.seed.stripePriceId, quantity: 1 }],
                        metadata: {},
                        proration_behavior: "none",
                      },
                      {
                        start_date: boundary / 1000,
                        duration: { interval: "month", interval_count: 1 },
                        items: [{ price: "price_lower", quantity: 1 }],
                        metadata,
                        proration_behavior: "none",
                        billing_cycle_anchor: "phase_start",
                      },
                    ],
                  },
                },
              ],
            });
            return { assignmentId, metadata, operationId: operation.id };
          }),
        );
        fixture.schedule.metadata = newer.metadata;
        fixture.schedule.phases[1]!.metadata = newer.metadata;
        const before = yield* billingFacts(db);
        if (evidence === "unchanged") {
          assert.deepStrictEqual(yield* consume(db, fixture), { changed: false });
          assert.deepStrictEqual(yield* billingFacts(db), before);
        } else {
          const receipt = yield* receiveWebhookEvent({ db, tables: app }, fixture.input);
          const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
          assert.isNotNull(claim);
          let changed: Effect.Success<ReturnType<typeof billingState>> | undefined;
          let notifications = 0;
          const successorRows = yield* db.all(
            app.synza_stripe_subscription.where({ id: newer.operationId }),
          );
          const successorRequests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
            successorRows[0]!.retainedRequests,
          );
          const concurrent: JazzDb = {
            ...db,
            serializableTransaction: (body) =>
              db.serializableTransaction(body).pipe(
                Effect.tap((result) =>
                  Effect.gen(function* () {
                    // Change valid retained evidence after the successor snapshot has
                    // left its read transaction, before acceptance can recheck it.
                    if (
                      changed ||
                      typeof result !== "object" ||
                      result === null ||
                      !("operation" in result) ||
                      typeof result.operation !== "object" ||
                      result.operation === null ||
                      !("id" in result.operation) ||
                      result.operation.id !== newer.operationId
                    )
                      return;
                    yield* db.serializableTransaction((tx) =>
                      tx.update(app.synza_stripe_subscription, newer.operationId, {
                        retainedRequests: successorRequests.map(
                          ({ ownedEmptyMetadataKeys, ...request }) => ({
                            ...request,
                            senderFinishedAt: new Date(scheduledAt + 1).toISOString(),
                            ...(ownedEmptyMetadataKeys
                              ? { ownedEmptyMetadataKeys: [...ownedEmptyMetadataKeys] }
                              : {}),
                          }),
                        ),
                      }),
                    );
                    changed = yield* billingState(db);
                  }),
                ),
              ),
          };
          const error = yield* Effect.flip(
            consumeScheduleNotification(
              {
                db: concurrent,
                tables: app,
                apiKey: "unused-local-key",
                stripeConfig: { httpClient: fixture.httpClient },
                on: {
                  "customer.updated": () => {
                    notifications++;
                  },
                },
              },
              claim!,
            ),
          );
          assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
          assert.isDefined(changed);
          assert.deepStrictEqual(yield* billingState(db), changed);
          assert.strictEqual(changed!.webhookEvents[0]!.id, receipt.eventRowId);
          assert.strictEqual(changed!.webhookEvents[0]!.claimId, claim!.claimId);
          assert.strictEqual(changed!.webhookEvents[0]!.status, "processing");
          assert.strictEqual(notifications, 0);
          assert(fixture.source.requests.every((request) => request.method === "GET"));
        }
        assert.strictEqual(
          (yield* db.all(app.synza_subscriptions.where({ id: newer.assignmentId })))[0]?.phase,
          "scheduled",
        );
      }),
  );
});
