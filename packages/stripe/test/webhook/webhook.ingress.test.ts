import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { JazzError } from "jazz-tools/effect";
import Stripe from "stripe";
import { stripeApiVersion } from "../../src/internal/stripeRequest.ts";
import { makeStripeWebhookIngress } from "../../src/webhook/webhook.ingress.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { billingState, openWebhookStore } from "../fixtures/webhook.fixture.ts";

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
          data: [{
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
          }],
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

// @lat: [[stripeExecution#Processing and recovery decisions]]
describe("Signed invoice ingress", () => {
  it.effect("stores historical parent identities and line periods before acknowledging; duplicate is durable", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({ db, tables: app, ...stripeOptions, signingSecret, destination });
      assert.strictEqual((yield* handler(signedRequest(snapshot()))).status, 200);
      const state = yield* billingState(db);
      assert.strictEqual(state.webhookEvents.length, 1);
      assert.deepStrictEqual(state.webhookEvents[0]!.processingInput, {
        version: 1,
        kind: "invoicePaid",
        webhookIdentities: {
          eventId: "evt_invoice_paid",
          type: "invoice.paid",
          apiVersion: stripeApiVersion,
          ...destination,
          subscriptionId: "sub_local",
          stripeCustomerId: "cus_local",
          operationId: "operation_local",
          planVersionId: "version_local",
        },
        invoiceId: "in_local",
        lines: [{ subscriptionItemId: "si_local", periodStartsAt: 100, periodEndsAt: 200 }],
      });
      assert.strictEqual(state.webhookEvents[0]!.status, "pending");
      assert.strictEqual(state.stripeInvoices.length, 0);
      assert.strictEqual((yield* handler(signedRequest(snapshot()))).status, 200);
      assert.deepStrictEqual(yield* billingState(db), state);
    }),
  );

  it.effect.each([
    { name: "wrong secret", options: { secret: "wrong" } },
    { name: "stale signature", options: { timestamp: 1 } },
  ])("rejects $name without durable work", ({ options }) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({ db, tables: app, ...stripeOptions, signingSecret, destination });
      assert.strictEqual((yield* handler(signedRequest(snapshot(), options))).status, 400);
      assert.strictEqual((yield* billingState(db)).webhookEvents.length, 0);
    }),
  );

  it.effect.each(["expanded", "emptyCustomer", "emptySubscription", "missingSubscription"])(
    "preserves required expandable identities: %s",
    (kind) => Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({ db, tables: app, ...stripeOptions, signingSecret, destination });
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
                subscription: kind === "missingSubscription"
                  ? null : { id: kind === "emptySubscription" ? "" : "sub_local" },
              },
            },
          },
        },
      };
      assert.strictEqual((yield* handler(signedRequest(payload))).status, kind === "expanded" ? 200 : 400);
      const state = yield* billingState(db);
      assert.lengthOf(state.webhookEvents, kind === "expanded" ? 1 : 0);
      if (kind === "expanded") {
        const stored = state.webhookEvents[0]!.processingInput!;
        assert.strictEqual(stored.webhookIdentities.stripeCustomerId, "cus_local");
        assert.strictEqual(stored.webhookIdentities.subscriptionId, "sub_local");
      }
    }),
  );

  it.effect.each([
    "version", "account", "mode", "invoiceMode", "pagination", "metadata", "linePeriod",
    "lineSubscription", "missingLines", "malformed",
  ])("rejects invalid snapshot: %s", (kind) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({ db, tables: app, ...stripeOptions, signingSecret, destination });
      const event = snapshot();
      if (kind === "version") event.api_version = "old_version";
      if (kind === "mode") event.livemode = true;
      if (kind === "invoiceMode") event.data.object.livemode = true;
      if (kind === "pagination") event.data.object.lines.has_more = true;
      if (kind === "metadata") event.data.object.parent.subscription_details.metadata.synza_operation_id = "";
      if (kind === "linePeriod") event.data.object.lines.data[0]!.period.start = 100.5;
      if (kind === "lineSubscription")
        event.data.object.lines.data[0]!.parent.subscription_item_details.subscription = "sub_other";
      if (kind === "missingLines") event.data.object.lines.data = [];
      const payload = kind === "account" ? { ...event, account: "acct_other" } :
        kind === "malformed" ? { ...event, data: null } : event;
      assert.strictEqual((yield* handler(signedRequest(payload))).status, 400);
      assert.strictEqual((yield* billingState(db)).webhookEvents.length, 0);
    }),
  );

  it.effect("returns 422 for unsupported signed events without recording completion", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({ db, tables: app, ...stripeOptions, signingSecret, destination });
      assert.strictEqual((yield* handler(signedRequest({ ...snapshot(), type: "invoice.created" }))).status, 422);
      assert.strictEqual((yield* billingState(db)).webhookEvents.length, 0);
    }),
  );

  it.effect("returns 500 on conflicting receipt and preserves accepted input", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({ db, tables: app, ...stripeOptions, signingSecret, destination });
      assert.strictEqual((yield* handler(signedRequest(snapshot()))).status, 200);
      const before = yield* billingState(db);
      const changed = snapshot();
      changed.data.object.lines.data[0]!.period.end = 201;
      assert.strictEqual((yield* handler(signedRequest(changed))).status, 500);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("does not acknowledge an uncertain receipt; redelivery preserves the committed identity", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      // Real commit, then a simulated lost durability response at the storage boundary.
      const uncertainDb = {
        ...db,
        serializableTransaction: ((body) =>
          db.serializableTransaction(body).pipe(Effect.flatMap(() =>
            Effect.fail(new JazzError({ operation: "serializableTransaction", cause: "lost response" })),
          ))) satisfies typeof db.serializableTransaction,
      };
      const handler = makeStripeWebhookIngress({
        db: uncertainDb, tables: app, ...stripeOptions, signingSecret, destination,
      });
      assert.strictEqual((yield* handler(signedRequest(snapshot()))).status, 500);
      const committed = yield* billingState(db);
      assert.strictEqual(committed.webhookEvents.length, 1);
      const recovered = makeStripeWebhookIngress({ db, tables: app, ...stripeOptions, signingSecret, destination });
      assert.strictEqual((yield* recovered(signedRequest(snapshot()))).status, 200);
      assert.deepStrictEqual(yield* billingState(db), committed);
    }),
  );

  it.effect.each(["missingSignature", "readBody", "changedBody", "invalidJson"])(
    "rejects unusable raw request: %s",
    (kind) => Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const handler = makeStripeWebhookIngress({ db, tables: app, ...stripeOptions, signingSecret, destination });
      let request = signedRequest(snapshot());
      if (kind === "missingSignature") request.headers.delete("stripe-signature");
      if (kind === "readBody") yield* Effect.promise(() => request.text());
      if (kind === "changedBody")
        request = new Request(request.url, { method: "POST", body: "{}", headers: request.headers });
      if (kind === "invalidJson") {
        const payload = "{";
        request = new Request(request.url, {
          method: "POST", body: payload,
          headers: { "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret }) },
        });
      }
      assert.strictEqual((yield* handler(request)).status, 400);
      assert.strictEqual((yield* billingState(db)).webhookEvents.length, 0);
    }),
  );
});
