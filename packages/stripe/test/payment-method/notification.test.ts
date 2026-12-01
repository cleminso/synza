import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, it } from "@effect/vitest";
import { Effect, Stream } from "effect";
import { createJazz, sqlite } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";
import Stripe from "stripe";

import { billingTransaction } from "synza/effect";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { consumePaymentMethodObservation } from "#payment-method/consumeNotification.ts";
import { consumeSubscriptionUpdate } from "#subscription/consumeLifecycleNotification.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";
import { makeStripeWebhookIngress } from "#webhook/webhook.ingress.ts";
import { markWebhookProcessed } from "#webhook/webhook.storage.ts";

import {
  assertCompactedWebhookWork,
  billingState,
  openWebhookStore,
  startStripeBilling,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };
import { paymentObservationFixture } from "../fixtures/paymentMethodObservation.fixture.ts";
import {
  seedScheduledFree,
  makeScheduledFreeTransport,
} from "../fixtures/scheduledFree.fixture.ts";

const signingSecret = "whsec_payment_observations";
const destination = { accountId: "acct_local", livemode: false };

function signedRequest(type: string, object: unknown, eventId: string, secret = signingSecret) {
  const payload = JSON.stringify({
    id: eventId,
    object: "event",
    type,
    api_version: stripeApiVersion,
    livemode: false,
    data: { object },
  });
  return new Request("https://example.test/synza/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": Stripe.webhooks.generateTestHeaderString({
        payload,
        secret,
      }),
    },
    body: payload,
  });
}

// @lat: [[stripeNotifications#Notifications and reconciliation]]
it.effect("retains ownerless signed detachment without provider calls", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    let reads = 0;
    const ingress = makeStripeWebhookIngress({
      db,
      tables: app,
      apiKey: "unused_test_key",
      signingSecret,
      destination,
      stripeConfig: {
        httpClient: {
          getClientName: () => "forbidden-provider-read",
          makeRequest: async () => {
            reads++;
            throw new Error("Ingress must not call Stripe.");
          },
        },
      },
    });
    const response = yield* ingress(
      signedRequest(
        "payment_method.detached",
        {
          id: "pm_detached",
          object: "payment_method",
          customer: null,
          livemode: false,
          type: "card",
        },
        "evt_detached",
      ),
    );
    assert.strictEqual(response.status, 200);
    assert.strictEqual(reads, 0);
    const receipts = yield* db.all(
      app.synza_stripe_webhook_event.where({ eventId: "evt_detached" }),
    );
    assert.lengthOf(receipts, 1);
    assert.strictEqual(receipts[0]!.status, "pending");
    assert.deepInclude(receipts[0]!, {
      kind: "paymentMethod",
      paymentMethodId: "pm_detached",
      type: "payment_method.detached",
    });
    assert.isEmpty(yield* db.all(app.synza_stripe_payment_method));
  }),
);

// @lat: [[stripeNotifications#Notifications and reconciliation]]
it.effect.each([
  "payment_method.attached",
  "payment_method.updated",
  "payment_method.automatically_updated",
])("retains signed %s work without provider reads", (type) =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const ingress = makeStripeWebhookIngress({
      db,
      tables: app,
      apiKey: "unused_test_key",
      signingSecret,
      destination,
    });
    const response = yield* ingress(
      signedRequest(
        type,
        {
          id: "pm_current",
          object: "payment_method",
          customer: "cus_known",
          livemode: false,
          type: "card",
        },
        `evt_${type}`,
      ),
    );
    assert.strictEqual(response.status, 200);
    const rows = yield* db.all(app.synza_stripe_webhook_event);
    assert.lengthOf(rows, 1);
    assert.strictEqual(rows[0]!.paymentMethodId, "pm_current");
    assert.deepInclude(rows[0]!, {
      kind: "paymentMethod",
      paymentMethodId: "pm_current",
      type,
    });
  }),
);

// @lat: [[stripeNotifications#Notifications and reconciliation]]
it.effect("separates default observation from missing subscription business correlation", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const ingress = makeStripeWebhookIngress({
      db,
      tables: app,
      apiKey: "unused_test_key",
      signingSecret,
      destination,
    });
    for (const [type, object] of [
      [
        "customer.updated",
        {
          id: "cus_known",
          object: "customer",
          livemode: false,
          invoice_settings: { default_payment_method: null },
        },
      ],
      [
        "customer.subscription.updated",
        {
          id: "sub_known",
          object: "subscription",
          livemode: false,
          customer: "cus_known",
          metadata: {},
          default_payment_method: "pm_current",
        },
      ],
    ] as const) {
      assert.strictEqual((yield* ingress(signedRequest(type, object, `evt_${type}`))).status, 200);
    }
    const rows = yield* db.all(app.synza_stripe_webhook_event);
    assert.lengthOf(rows, 2);
    for (const row of rows) assert.deepInclude(row, { kind: "paymentDefault" });
    assert.isEmpty(yield* db.all(app.synza_customers));
  }),
);

// @lat: [[stripeExecution#Processing and recovery decisions]]
it.effect(
  "rejects a malformed explicit Subscription default instead of dropping its observation",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const ingress = makeStripeWebhookIngress({
        db,
        tables: app,
        apiKey: "unused_test_key",
        signingSecret,
        destination,
      });
      const response = yield* ingress(
        signedRequest(
          "customer.subscription.updated",
          {
            id: "sub_known",
            object: "subscription",
            livemode: false,
            customer: "cus_known",
            metadata: { synza_operation_id: "operation", synza_plan_version_id: "version" },
            default_payment_method: 42,
          },
          "evt_invalid_default",
        ),
      );
      assert.strictEqual(response.status, 400);
      assert.isEmpty(yield* db.all(app.synza_stripe_webhook_event));
    }),
);

// @lat: [[stripeNotifications#Notifications and reconciliation#Acceptance examples]]
it.effect("authenticates duplicates after processing and compacting their original work", () =>
  Effect.gen(function* () {
    const db = yield* openWebhookStore();
    const fixture = yield* paymentObservationFixture(db);
    const ingress = makeStripeWebhookIngress({
      ...fixture.options,
      signingSecret,
      destination,
    });
    const eventId = "evt_completed_authentication";
    const type = "payment_method.updated";
    const snapshot = structuredClone(fixture.transport.paymentMethod);
    assert.strictEqual((yield* ingress(signedRequest(type, snapshot, eventId))).status, 200);
    const pending = yield* db.all(app.synza_stripe_webhook_event.where({ eventId }));
    assert.lengthOf(pending, 1);
    const claim = yield* claimWebhookEvent(fixture.options, { eventRowId: pending[0]!.id });
    assert.isNotNull(claim);
    yield* consumePaymentMethodObservation(fixture.options, claim!);
    const completed = yield* billingState(db);
    assert.lengthOf(completed.webhookEvents, 1);
    const receipt = completed.webhookEvents[0]!;
    assert.strictEqual(receipt.id, pending[0]!.id);
    assert.strictEqual(receipt.eventId, eventId);
    assert.strictEqual(receipt.status, "processed");
    assert.instanceOf(receipt.processedAt, Date);
    assertCompactedWebhookWork(receipt);
    assert.lengthOf(completed.paymentMethods, 1);
    assert.deepInclude(completed.paymentMethods[0]!, {
      paymentMethodId: "pm_saved",
      customerId: fixture.seed.customerRowId,
      type: "card",
      cardBrand: "visa",
      cardLast4: "4242",
      cardExpMonth: 12,
      cardExpYear: 2035,
      detachedAt: null,
    });
    const reads = fixture.transport.requests.length;
    const invalid = signedRequest(type, snapshot, eventId, "whsec_wrong");
    assert.strictEqual((yield* ingress(invalid)).status, 400);
    assert.deepStrictEqual(yield* billingState(db), completed);
    assert.strictEqual(fixture.transport.requests.length, reads);
    assert.strictEqual((yield* ingress(signedRequest(type, snapshot, eventId))).status, 200);
    assert.deepStrictEqual(yield* billingState(db), completed);
    assert.strictEqual(fixture.transport.requests.length, reads);
  }),
);

// @lat: [[stripeExecution#Processing and recovery decisions]]
it.effect.each(["processing", "processed"] as const)(
  "preserves an older lifecycle receipt on signed redelivery: %s",
  (status) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const transport = makeScheduledFreeTransport(seed);
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, seed.input);
      const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
      assert(claim);
      if (status === "processed")
        yield* billingTransaction(db, (tx) => markWebhookProcessed(tx, app, receipt.eventRowId));
      let reads = 0;
      const ingress = makeStripeWebhookIngress({
        db,
        tables: app,
        apiKey: "unused_test_key",
        signingSecret,
        destination,
        stripeConfig: {
          httpClient: Stripe.createFetchHttpClient(async () => {
            reads++;
            throw new Error("Duplicate receipt must not call Stripe.");
          }),
        },
      });
      const before = yield* billingState(db);
      const snapshot = { ...transport.subscription, default_payment_method: "pm_current" };
      assert.strictEqual(
        (yield* ingress(signedRequest(seed.input.type, snapshot, seed.input.eventId))).status,
        200,
      );
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(reads, 0);
      const conflicting = {
        ...snapshot,
        metadata: { ...snapshot.metadata, synza_plan_version_id: "another-version" },
      };
      assert.strictEqual(
        (yield* ingress(signedRequest(seed.input.type, conflicting, seed.input.eventId))).status,
        status === "processed" ? 200 : 500,
      );
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
);

// @lat: [[stripeExecution#Processing and recovery decisions]]
it.effect.each([true, false])(
  "accepts default projection with lifecycle business work only when verified: %s",
  (verified) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const transport = makeScheduledFreeTransport(seed);
      Object.assign(transport.subscription, { default_payment_method: "pm_subscription" });
      if (!verified) Object.assign(transport.subscription, { pending_update: { expires_at: 999 } });
      const options = {
        db,
        tables: app,
        apiKey: "unused_test_key",
        signingSecret,
        destination,
        stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
      };
      const ingress = makeStripeWebhookIngress(options);
      assert.strictEqual(
        (yield* ingress(
          signedRequest(
            "customer.subscription.updated",
            transport.subscription,
            "evt_lifecycle_default",
          ),
        )).status,
        200,
      );
      const rows = yield* db.all(app.synza_stripe_webhook_event);
      assert.deepInclude(rows[0]!, {
        kind: "lifecycle",
        observePaymentDefault: true,
      });
      const claim = yield* claimWebhookEvent(options, { eventRowId: rows[0]!.id });
      assert(claim);
      const before = yield* billingState(db);
      const result = yield* Effect.result(consumeSubscriptionUpdate(options, claim));
      const after = yield* billingState(db);
      if (!verified) {
        assert.strictEqual(result._tag, "Failure");
        assert.deepStrictEqual(after, before);
      } else {
        assert(result._tag === "Success");
        assert.deepStrictEqual(result.success, { changed: true });
        const target = after.subscriptions.find((row) => row.id === seed.targetAssignmentId)!;
        const source = after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
        const operation = after.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        assert.strictEqual(target.phase, "assigned");
        assert.strictEqual(source.phase, "ended");
        assert.strictEqual(operation.outcome, "accepted");
        assert.strictEqual(operation.resultAssignmentId, target.id);
        assert.strictEqual(after.webhookEvents[0]!.status, "processed");
        const targets = after.stripeSubscriptions.filter(
          (row) => row.subscriptionId === seed.subscriptionId,
        );
        assert.isAbove(targets.length, 0);
        for (const target of targets)
          assert.strictEqual(target.defaultPaymentMethodId, "pm_subscription");
      }
    }),
);

// @lat: [[stripeExecution#Processing and recovery decisions]]
it.effect("recovers ownerless detachment and rejects late attachment after SQLite reopen", () =>
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "synza-method-observation-"))),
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
    let methodReads = 0;
    const noProvider = Stripe.createFetchHttpClient(async (input) => {
      const path = new URL(input instanceof Request ? input.url : input.toString()).pathname;
      if (path === "/v1/account") return Response.json({ id: destination.accountId });
      if (path === "/v1/balance") return Response.json({ livemode: destination.livemode });
      methodReads++;
      throw new Error("Retained detachment must prevent method reads and restoration.");
    });
    const optionsFor = (db: ReturnType<typeof Jazz.fromDb>) => ({
      db,
      tables: app,
      apiKey: "unused_test_key",
      signingSecret,
      destination,
      stripeConfig: { httpClient: noProvider, maxNetworkRetries: 0 },
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const db = yield* open();
        const ingress = makeStripeWebhookIngress(optionsFor(db));
        for (const [eventId, type, customer] of [
          ["evt_detach_first", "payment_method.detached", null],
          ["evt_late_attach", "payment_method.attached", "cus_former"],
        ] as const) {
          assert.strictEqual(
            (yield* ingress(
              signedRequest(
                type,
                {
                  id: "pm_terminal",
                  object: "payment_method",
                  livemode: false,
                  customer,
                  type: "card",
                },
                eventId,
              ),
            )).status,
            200,
          );
        }
        assert.isTrue(
          (yield* db.all(app.synza_stripe_webhook_event)).every((row) => row.status === "pending"),
        );
      }),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const db = yield* open();
        assert.lengthOf(yield* db.all(app.synza_stripe_webhook_event), 2);
        yield* startStripeBilling({
          ...optionsFor(db),
          approvedReturnOrigins: ["https://example.test"],
        });
        yield* db.stream(app.synza_stripe_webhook_event).pipe(
          Stream.filter(
            (rows) => rows.length === 2 && rows.every((row) => row.status === "processed"),
          ),
          Stream.take(1),
          Stream.runCollect,
        );
        assert.isEmpty(yield* db.all(app.synza_stripe_payment_method));
        assert.isEmpty(yield* db.all(app.synza_customers));
        assert.strictEqual(methodReads, 0);
      }),
    );
  }),
);
