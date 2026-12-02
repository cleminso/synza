import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { JazzError } from "jazz-tools/effect";
import Stripe from "stripe";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { makeStripeWebhookIngress } from "#webhook/webhook.ingress.ts";
import { decodeWebhookEventInput } from "#webhook/webhook.storage.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

const signingSecret = "whsec_ingress_fixture";
// Real SDK signature verification; no Stripe API requests are available.
const stripeOptions = {
  apiKey: "sk_test_fixture",
  stripeConfig: {
    httpClient: Stripe.createFetchHttpClient(async () => {
      throw new Error("Ingress must not call Stripe.");
    }),
  },
};
const stripe = new Stripe(stripeOptions.apiKey, stripeOptions.stripeConfig);
const destination = { accountId: "acct_local", livemode: false };

function snapshot() {
  return {
    id: "evt_invoice_paid",
    object: "event",
    type: "invoice.paid",
    api_version: stripeApiVersion,
    livemode: false,
    data: {
      object: {
        id: "in_local",
        object: "invoice",
        customer: "cus_local",
        livemode: false,
        status: "paid",
        period_start: 10,
        period_end: 20,
        metadata: { synza_operation_id: "wrong_invoice_metadata" },
        parent: {
          type: "subscription_details",
          subscription_details: {
            subscription: "sub_local",
            metadata: {
              synza_operation_id: "operation_local",
              synza_plan_version_id: "version_local",
            },
          },
        },
        lines: {
          object: "list",
          has_more: false,
          data: [
            {
              id: "il_local",
              object: "line_item",
              parent: {
                type: "subscription_item_details",
                subscription_item_details: {
                  subscription: "sub_local",
                  subscription_item: "si_local",
                },
              },
              period: { start: 100, end: 200 },
            },
          ],
        },
      },
    },
  };
}

function signedRequest(event: unknown, options?: { secret?: string; timestamp?: number }) {
  const payload = JSON.stringify(event, null, 2);
  return new Request("https://billing.test/stripe", {
    method: "POST",
    body: payload,
    headers: {
      "stripe-signature": stripe.webhooks.generateTestHeaderString({
        payload,
        secret: options?.secret ?? signingSecret,
        timestamp: options?.timestamp,
      }),
    },
  });
}

function subscriptionSnapshot() {
  return {
    ...snapshot(),
    id: "evt_subscription_updated",
    type: "customer.subscription.updated" as const,
    data: {
      object: {
        id: "sub_local",
        object: "subscription",
        customer: "cus_local",
        livemode: false,
        metadata: {
          synza_operation_id: "operation_local",
          synza_plan_version_id: "version_local",
        },
      },
    },
  };
}

function checkoutSnapshot() {
  return {
    ...snapshot(),
    id: "evt_checkout",
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_local",
        object: "checkout.session",
        mode: "subscription",
        status: "complete",
        customer: { id: "cus_local" },
        subscription: { id: "sub_local" },
        livemode: false,
        client_reference_id: "operation_local",
        metadata: {
          synza_operation_id: "operation_local",
          synza_plan_version_id: "version_local",
          synza_request_id: "request_local",
        },
      },
    },
  };
}

function upgradeSnapshot() {
  const event = snapshot();
  return {
    ...event,
    id: "evt_upgrade",
    type: "invoice.paid",
    request: { idempotency_key: "payment_continuation" },
    data: {
      object: {
        ...event.data.object,
        billing_reason: "subscription_update",
        parent: {
          type: "subscription_details",
          subscription_details: {
            subscription: "sub_local",
            metadata: { synza_operation_id: "original_source" },
          },
        },
        lines: {
          object: "list",
          has_more: false,
          data: [
            {
              id: "il_credit",
              amount: -600,
              quantity: 1,
              parent: {
                type: "subscription_item_details",
                subscription_item_details: {
                  subscription: "sub_local",
                  subscription_item: "si_local",
                  proration: true,
                },
              },
              pricing: { type: "price_details", price_details: { price: "price_source" } },
              period: { start: 150, end: 200 },
            },
            {
              id: "il_debit",
              amount: 1200,
              quantity: 1,
              parent: {
                type: "subscription_item_details",
                subscription_item_details: {
                  subscription: "sub_local",
                  subscription_item: "si_local",
                  proration: true,
                },
              },
              pricing: { type: "price_details", price_details: { price: "price_target" } },
              period: { start: 150, end: 200 },
            },
          ],
        },
      },
    },
  };
}

// @lat: [[stripeNotifications#Notifications and reconciliation]]
describe("Signed upgrade ingress", () => {
  it.effect.each([null, undefined] as const)(
    "retains upgrade identity without snapshot lines: %s",
    (lines) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const handler = makeStripeWebhookIngress({
          db,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        const event = upgradeSnapshot();
        assert.strictEqual(
          (yield* handler(
            signedRequest({
              ...event,
              data: { object: { ...event.data.object, lines } },
            }),
          )).status,
          200,
        );
        assert.deepInclude(
          yield* decodeWebhookEventInput((yield* billingState(db)).webhookEvents[0]!),
          {
            kind: "upgrade",
            invoiceId: "in_local",
            subscriptionId: "sub_local",
            operationId: "original_source",
            requestKey: "payment_continuation",
          },
        );
      }),
  );

  it.effect(
    "retains original upgrade metadata and payment request identity without copied lines",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const handler = makeStripeWebhookIngress({
          db,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        const event = upgradeSnapshot();
        assert.strictEqual((yield* handler(signedRequest(event))).status, 200);
        const before = yield* billingState(db);
        assert.deepInclude(yield* decodeWebhookEventInput(before.webhookEvents[0]!), {
          kind: "upgrade",
          eventId: "evt_upgrade",
          type: "invoice.paid",
          apiVersion: stripeApiVersion,
          ...destination,
          stripeCustomerId: "cus_local",
          subscriptionId: "sub_local",
          invoiceId: "in_local",
          requestKey: "payment_continuation",
          operationId: "original_source",
        });
        assert.strictEqual((yield* handler(signedRequest(event))).status, 200);
        assert.deepStrictEqual(yield* billingState(db), before);
      }),
  );

  it.effect.each([
    "customer.subscription.pending_update_applied",
    "customer.subscription.pending_update_expired",
  ] as const)("retains a recoverable %s receipt without provider reads", (type) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({
        db,
        tables: app,
        ...stripeOptions,
        signingSecret,
        destination,
      });
      const subscription = subscriptionSnapshot();
      const event = {
        ...subscription,
        type,
        data: {
          object: {
            ...subscription.data.object,
            latest_invoice: "in_upgrade",
            pending_update: null,
          },
        },
      };
      assert.strictEqual((yield* handler(signedRequest(event))).status, 200);
      const state = yield* billingState(db);
      assert.deepInclude(yield* decodeWebhookEventInput(state.webhookEvents[0]!), {
        kind: "upgrade",
        invoiceId: "in_upgrade",
        requestKey: null,
        operationId: subscription.data.object.metadata.synza_operation_id,
        planVersionId: subscription.data.object.metadata.synza_plan_version_id,
        eventId: subscription.id,
        type,
        apiVersion: stripeApiVersion,
        ...destination,
        stripeCustomerId: "cus_local",
        subscriptionId: "sub_local",
      });
    }),
  );

  it.effect.each(["mode", "subscription"] as const)(
    "rejects unsupported upgrade %s before receipt",
    (field) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const handler = makeStripeWebhookIngress({
          db,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        const event = upgradeSnapshot();
        if (field === "mode") event.data.object.livemode = true;
        if (field === "subscription")
          event.data.object.parent.subscription_details.subscription = "";
        assert.strictEqual((yield* handler(signedRequest(event))).status, 400);
        assert.isEmpty((yield* billingState(db)).webhookEvents);
      }),
  );
});

// @lat: [[stripeNotifications#Notifications and reconciliation]]
describe("Signed Checkout completion ingress", () => {
  it.effect("retains original Checkout correlation without provider calls", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({
        db,
        tables: app,
        ...stripeOptions,
        signingSecret,
        destination,
      });
      const event = checkoutSnapshot();
      assert.strictEqual((yield* handler(signedRequest(event))).status, 200);
      const before = yield* billingState(db);
      assert.lengthOf(before.webhookEvents, 1);
      assert.deepInclude(yield* decodeWebhookEventInput(before.webhookEvents[0]!), {
        kind: "checkoutCompleted",
        checkoutSessionId: "cs_local",
        metadataRequestId: "request_local",
        eventId: "evt_checkout",
        type: "checkout.session.completed",
        apiVersion: stripeApiVersion,
        ...destination,
        stripeCustomerId: "cus_local",
        subscriptionId: "sub_local",
        operationId: "operation_local",
        planVersionId: "version_local",
      });
      assert.strictEqual((yield* handler(signedRequest(event))).status, 200);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect.each(["reference", "mode", "request", "status", "destination"] as const)(
    "rejects invalid Checkout %s without receipt",
    (field) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const handler = makeStripeWebhookIngress({
          db,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        const event = checkoutSnapshot();
        if (field === "reference") event.data.object.client_reference_id = "other_operation";
        if (field === "mode") event.data.object.mode = "payment";
        if (field === "request") event.data.object.metadata.synza_request_id = "";
        if (field === "status") event.data.object.status = "open";
        if (field === "destination") event.data.object.livemode = true;
        assert.strictEqual((yield* handler(signedRequest(event))).status, 400);
        assert.isEmpty((yield* billingState(db)).webhookEvents);
      }),
  );
});

// @lat: [[stripeSchema#Stripe tables#Webhook event]]
describe("Signed subscription update ingress", () => {
  it.effect.each(["customer.subscription.created", "customer.subscription.deleted"] as const)(
    "retains original identities for %s",
    (type) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const handler = makeStripeWebhookIngress({
          db,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        assert.strictEqual(
          (yield* handler(signedRequest({ ...subscriptionSnapshot(), type }))).status,
          200,
        );
        const state = yield* billingState(db);
        assert.lengthOf(state.webhookEvents, 1);
        assert.strictEqual(state.webhookEvents[0]!.type, type);
        assert.strictEqual(state.webhookEvents[0]!.status, "pending");
      }),
  );

  it.effect.each(["id", "expanded"] as const)(
    "retains original snapshot identities with %s Customer",
    (customer) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        let providerCalls = 0;
        const handler = makeStripeWebhookIngress({
          db,
          tables: app,
          apiKey: "sk_test_fixture",
          signingSecret,
          destination,
          stripeConfig: {
            httpClient: Stripe.createFetchHttpClient(async () => {
              providerCalls++;
              throw new Error("Ingress must not call Stripe.");
            }),
          },
        });
        const event = subscriptionSnapshot();
        const payload = {
          ...event,
          data: {
            object: {
              ...event.data.object,
              customer: customer === "expanded" ? { id: "cus_local" } : "cus_local",
            },
          },
        };
        assert.strictEqual((yield* handler(signedRequest(payload))).status, 200);
        const before = yield* billingState(db);
        assert.lengthOf(before.webhookEvents, 1);
        const receipt = before.webhookEvents[0]!;
        assert.strictEqual(receipt.status, "pending");
        assert.deepInclude(yield* decodeWebhookEventInput(receipt), {
          kind: "lifecycle",
          eventId: event.id,
          type: event.type,
          apiVersion: stripeApiVersion,
          ...destination,
          subscriptionId: "sub_local",
          stripeCustomerId: "cus_local",
          operationId: "operation_local",
          planVersionId: "version_local",
        });
        assert.strictEqual((yield* handler(signedRequest(payload))).status, 200);
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.strictEqual(providerCalls, 0);
      }),
  );

  it.effect.each([
    "signature",
    "version",
    "account",
    "context",
    "mode",
    "subscriptionMode",
    "object",
    "subscription",
    "customer",
    "nullCustomer",
    "metadata",
    "planVersion",
  ])("rejects invalid subscription %s without receipt", (kind) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({
        db,
        tables: app,
        ...stripeOptions,
        signingSecret,
        destination,
      });
      const event = subscriptionSnapshot();
      const subscription = event.data.object;
      let payload: unknown = event;
      if (kind === "version") event.api_version = "old_version";
      if (kind === "mode") event.livemode = true;
      if (kind === "subscriptionMode") subscription.livemode = true;
      if (kind === "object") subscription.object = "customer";
      if (kind === "subscription") subscription.id = "";
      if (kind === "customer") subscription.customer = "";
      if (kind === "metadata") subscription.metadata.synza_operation_id = "";
      if (kind === "planVersion") subscription.metadata.synza_plan_version_id = "";
      if (kind === "nullCustomer")
        payload = { ...event, data: { object: { ...subscription, customer: null } } };
      if (kind === "account") payload = { ...event, account: "acct_other" };
      if (kind === "context") payload = { ...event, context: "acct_other" };
      const before = yield* billingState(db);
      assert.strictEqual(
        (yield* handler(
          signedRequest(payload, kind === "signature" ? { secret: "wrong" } : undefined),
        )).status,
        400,
      );
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );
});

const scheduleEvents = [
  "subscription_schedule.created",
  "subscription_schedule.updated",
  "subscription_schedule.released",
  "subscription_schedule.completed",
  "subscription_schedule.canceled",
  "subscription_schedule.aborted",
] as const;

function scheduleSnapshot(type: (typeof scheduleEvents)[number]) {
  const released = type === "subscription_schedule.released";
  const canceled =
    type === "subscription_schedule.canceled" || type === "subscription_schedule.aborted";
  const completed = type === "subscription_schedule.completed";
  return {
    ...snapshot(),
    id: `evt_${type}`,
    type,
    request: { id: "req_local", idempotency_key: "request_local" },
    data: {
      object: {
        id: "sub_sched_local",
        object: "subscription_schedule",
        customer: "cus_local",
        livemode: false,
        subscription: released ? null : "sub_local",
        released_subscription: released ? "sub_local" : null,
        status: released ? "released" : canceled ? "canceled" : completed ? "completed" : "active",
        end_behavior: "release",
        canceled_at: canceled ? 150 : null,
        released_at: released ? 150 : null,
        completed_at: completed ? 300 : null,
        metadata: {},
        phases: [
          {
            start_date: 100,
            end_date: 200,
            items: [{ price: { id: "price_local" }, quantity: 1 }],
            metadata: {
              synza_operation_id: "operation_local",
              synza_plan_version_id: "version_local",
              synza_request_id: "request_local",
            },
          },
        ],
      },
    },
  };
}

// @lat: [[stripeNotifications#Notifications and reconciliation]]
describe("Signed schedule ingress", () => {
  it.effect("retains schedule identity without copied configuration or terminal dates", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({
        db,
        tables: app,
        ...stripeOptions,
        signingSecret,
        destination,
      });
      const event = scheduleSnapshot("subscription_schedule.updated");
      const {
        phases: _phases,
        status: _status,
        end_behavior: _endBehavior,
        canceled_at: _canceledAt,
        released_at: _releasedAt,
        completed_at: _completedAt,
        ...identity
      } = event.data.object;
      assert.strictEqual(
        (yield* handler(
          signedRequest({
            ...event,
            data: { object: identity },
          }),
        )).status,
        200,
      );
      assert.deepInclude(
        yield* decodeWebhookEventInput((yield* billingState(db)).webhookEvents[0]!),
        {
          kind: "schedule",
          scheduleId: "sub_sched_local",
          subscriptionId: "sub_local",
          requestKey: "request_local",
        },
      );
    }),
  );

  it.effect.each(scheduleEvents)(
    "retains recoverable %s snapshots without provider calls",
    (type) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const handler = makeStripeWebhookIngress({
          db,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        const event = scheduleSnapshot(type);
        assert.strictEqual((yield* handler(signedRequest(event))).status, 200);
        const before = yield* billingState(db);
        assert.lengthOf(before.webhookEvents, 1);
        const input = yield* decodeWebhookEventInput(before.webhookEvents[0]!);
        assert(input.kind === "schedule");
        assert.strictEqual(input.requestKey, "request_local");
        assert.strictEqual(input.scheduleId, "sub_sched_local");
        assert.strictEqual(input.releasedSubscriptionId, event.data.object.released_subscription);
        assert.isNull(input.operationId);
        assert.isNull(input.planVersionId);
        assert.isNull(input.metadataRequestId);
        assert.strictEqual((yield* handler(signedRequest(event))).status, 200);
        assert.deepStrictEqual(yield* billingState(db), before);
      }),
  );

  it.effect.each(["mode", "emptyMetadata"] as const)(
    "rejects invalid schedule %s without receipt",
    (kind) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const handler = makeStripeWebhookIngress({
          db,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        const event = scheduleSnapshot("subscription_schedule.updated");
        if (kind === "mode") event.data.object.livemode = true;
        if (kind === "emptyMetadata")
          Object.assign(event.data.object.metadata, { synza_operation_id: "" });
        assert.strictEqual((yield* handler(signedRequest(event))).status, 400);
        assert.isEmpty((yield* billingState(db)).webhookEvents);
      }),
  );
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
describe("Signed invoice ingress", () => {
  it.effect("normalizes runtime destination fields before strict receipt validation", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const runtimeDestination = { ...destination, scope: "acct_local:false" };
      const handler = makeStripeWebhookIngress({
        db,
        tables: app,
        ...stripeOptions,
        signingSecret,
        destination: runtimeDestination,
      });
      assert.strictEqual((yield* handler(signedRequest(snapshot()))).status, 200);
      const state = yield* billingState(db);
      assert.lengthOf(state.webhookEvents, 1);
      const input = yield* decodeWebhookEventInput(state.webhookEvents[0]!);
      assert.deepInclude(input, destination);
      assert.isFalse(Object.hasOwn(input, "scope"));
      assert.isFalse(Object.hasOwn(state.webhookEvents[0]!, "scope"));
    }),
  );

  it.effect.each([
    { name: "missing", lines: undefined },
    { name: "null", lines: null },
    { name: "partial", lines: { object: "list", has_more: true, data: [] } },
    { name: "empty", lines: { object: "list", has_more: false, data: [] } },
    { name: "malformed", lines: { data: [{ period: { start: 100.5, end: 0 } }] } },
    {
      name: "duplicate and unrelated",
      lines: {
        object: "list",
        has_more: false,
        data: [snapshot().data.object.lines.data[0], snapshot().data.object.lines.data[0]].map(
          (line) => ({
            ...line,
            parent: {
              type: "subscription_item_details",
              subscription_item_details: { subscription: "sub_other" },
            },
          }),
        ),
      },
    },
  ])("retains renewal identity with $name snapshot lines and no provider reads", ({ lines }) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      let providerCalls = 0;
      const handler = makeStripeWebhookIngress({
        db,
        tables: app,
        ...stripeOptions,
        signingSecret,
        destination,
        stripeConfig: {
          httpClient: Stripe.createFetchHttpClient(async () => {
            providerCalls++;
            throw new Error("Ingress must not call Stripe.");
          }),
        },
      });
      const event = snapshot();
      assert.strictEqual(
        (yield* handler(
          signedRequest({ ...event, data: { object: { ...event.data.object, lines } } }),
        )).status,
        200,
      );
      const before = yield* billingState(db);
      assert.lengthOf(before.webhookEvents, 1);
      assert.deepStrictEqual(yield* decodeWebhookEventInput(before.webhookEvents[0]!), {
        kind: "invoicePaid",
        eventId: event.id,
        type: "invoice.paid",
        apiVersion: stripeApiVersion,
        ...destination,
        subscriptionId: "sub_local",
        stripeCustomerId: "cus_local",
        operationId: "operation_local",
        planVersionId: "version_local",
        invoiceId: "in_local",
      });
      assert.strictEqual((yield* handler(signedRequest(event))).status, 200);
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(providerCalls, 0);
    }),
  );

  it.effect.each([
    { name: "wrong secret", options: { secret: "wrong" } },
    { name: "stale signature", options: { timestamp: 1 } },
  ])("rejects $name without durable work", ({ options }) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({
        db,
        tables: app,
        ...stripeOptions,
        signingSecret,
        destination,
      });
      assert.strictEqual((yield* handler(signedRequest(snapshot(), options))).status, 400);
      assert.strictEqual((yield* billingState(db)).webhookEvents.length, 0);
    }),
  );

  it.effect.each(["expanded", "emptyCustomer", "emptySubscription", "missingSubscription"])(
    "preserves required expandable identities: %s",
    (kind) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const handler = makeStripeWebhookIngress({
          db,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        const event = snapshot();
        const invoice = event.data.object;
        const payload = {
          ...event,
          data: {
            object: {
              ...invoice,
              customer: { id: kind === "emptyCustomer" ? "" : "cus_local" },
              parent: {
                ...invoice.parent,
                subscription_details: {
                  ...invoice.parent.subscription_details,
                  subscription:
                    kind === "missingSubscription"
                      ? null
                      : { id: kind === "emptySubscription" ? "" : "sub_local" },
                },
              },
            },
          },
        };
        assert.strictEqual(
          (yield* handler(signedRequest(payload))).status,
          kind === "expanded" ? 200 : 400,
        );
        const state = yield* billingState(db);
        assert.lengthOf(state.webhookEvents, kind === "expanded" ? 1 : 0);
        if (kind === "expanded") {
          const stored = yield* decodeWebhookEventInput(state.webhookEvents[0]!);
          assert(stored.kind === "invoicePaid");
          assert.strictEqual(stored.stripeCustomerId, "cus_local");
          assert.strictEqual(stored.subscriptionId, "sub_local");
        }
      }),
  );

  it.effect.each([
    "version",
    "account",
    "mode",
    "invoiceMode",
    "metadata",
    "planVersion",
    "invoiceId",
    "object",
    "status",
    "context",
    "malformed",
  ])("rejects invalid snapshot: %s", (kind) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({
        db,
        tables: app,
        ...stripeOptions,
        signingSecret,
        destination,
      });
      const event = snapshot();
      if (kind === "version") event.api_version = "old_version";
      if (kind === "mode") event.livemode = true;
      if (kind === "invoiceMode") event.data.object.livemode = true;
      if (kind === "metadata")
        event.data.object.parent.subscription_details.metadata.synza_operation_id = "";
      if (kind === "planVersion")
        event.data.object.parent.subscription_details.metadata.synza_plan_version_id = "";
      if (kind === "invoiceId") event.data.object.id = "";
      if (kind === "object") event.data.object.object = "customer";
      if (kind === "status") event.data.object.status = "open";
      const payload =
        kind === "account"
          ? { ...event, account: "acct_other" }
          : kind === "context"
            ? { ...event, context: "acct_other" }
            : kind === "malformed"
              ? { ...event, data: null }
              : event;
      assert.strictEqual((yield* handler(signedRequest(payload))).status, 400);
      assert.strictEqual((yield* billingState(db)).webhookEvents.length, 0);
    }),
  );

  it.effect("returns 422 for unsupported signed events without recording completion", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({
        db,
        tables: app,
        ...stripeOptions,
        signingSecret,
        destination,
      });
      assert.strictEqual(
        (yield* handler(signedRequest({ ...snapshot(), type: "invoice.upcoming" }))).status,
        422,
      );
      assert.strictEqual(
        (yield* handler(
          signedRequest({
            ...snapshot(),
            type: "invoice_payment.paid",
            data: {
              object: {
                id: "inpay_local",
                object: "invoice_payment",
                invoice: "in_local",
                livemode: false,
                status: "paid",
              },
            },
          }),
        )).status,
        422,
      );
      assert.strictEqual((yield* billingState(db)).webhookEvents.length, 0);
    }),
  );

  it.effect("returns 500 on conflicting receipt and preserves accepted input", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({
        db,
        tables: app,
        ...stripeOptions,
        signingSecret,
        destination,
      });
      assert.strictEqual((yield* handler(signedRequest(snapshot()))).status, 200);
      const before = yield* billingState(db);
      const changed = snapshot();
      changed.data.object.id = "in_other";
      assert.strictEqual((yield* handler(signedRequest(changed))).status, 500);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect(
    "does not acknowledge an uncertain receipt; redelivery preserves the committed identity",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        // Real commit, then a simulated lost durability response at the storage boundary.
        const uncertainDb = {
          ...db,
          serializableTransaction: ((body) => {
            let wrote = false;
            return db
              .serializableTransaction((tx) =>
                body({
                  ...tx,
                  insert: Effect.fnUntraced(function* (table, data) {
                    const row = yield* tx.insert(table, data);
                    wrote = true;
                    return row;
                  }),
                }),
              )
              .pipe(
                Effect.flatMap((result) =>
                  wrote
                    ? Effect.fail(
                        new JazzError({
                          operation: "serializableTransaction",
                          cause: "lost response",
                        }),
                      )
                    : Effect.succeed(result),
                ),
              );
          }) satisfies typeof db.serializableTransaction,
        };
        const handler = makeStripeWebhookIngress({
          db: uncertainDb,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        assert.strictEqual((yield* handler(signedRequest(snapshot()))).status, 500);
        const committed = yield* billingState(db);
        assert.strictEqual(committed.webhookEvents.length, 1);
        const recovered = makeStripeWebhookIngress({
          db,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        assert.strictEqual((yield* recovered(signedRequest(snapshot()))).status, 200);
        assert.deepStrictEqual(yield* billingState(db), committed);
      }),
  );

  it.effect.each(["missingSignature", "readBody", "changedBody", "invalidJson"])(
    "rejects unusable raw request: %s",
    (kind) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const handler = makeStripeWebhookIngress({
          db,
          tables: app,
          ...stripeOptions,
          signingSecret,
          destination,
        });
        let request = signedRequest(snapshot());
        if (kind === "missingSignature") request.headers.delete("stripe-signature");
        if (kind === "readBody") yield* Effect.promise(() => request.text());
        if (kind === "changedBody")
          request = new Request(request.url, {
            method: "POST",
            body: "{}",
            headers: request.headers,
          });
        if (kind === "invalidJson") {
          const payload = "{";
          request = new Request(request.url, {
            method: "POST",
            body: payload,
            headers: {
              "stripe-signature": stripe.webhooks.generateTestHeaderString({
                payload,
                secret: signingSecret,
              }),
            },
          });
        }
        assert.strictEqual((yield* handler(request)).status, 400);
        assert.strictEqual((yield* billingState(db)).webhookEvents.length, 0);
      }),
  );
});
