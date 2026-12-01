import assert from "node:assert/strict";

import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { feature, plan } from "synza";
import {
  acceptReadyVersions,
  activatePaidAssignment,
  billingTransaction,
  report as reportEffect,
  retainCatalogVersions,
  scheduleAssignment,
  upsertCustomer,
} from "synza/effect";

import {
  operationMetadataKey,
  requestMetadataKey,
  versionMetadataKey,
} from "#checkout/purchase.storage.ts";
import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { transitionStepMetadataKey } from "#subscription/paidTransition.storage.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";

import { app } from "./generatedHost/jazz.generated.ts";

export const sourceStartsAt: number = Date.parse("2026-01-10T00:00:00.000Z");
export const boundary: number = Date.parse("2026-02-10T00:00:00.000Z");
export const scheduledAt: number = Date.parse("2026-01-20T00:00:00.000Z");
export const seededAt = sourceStartsAt;

const fresh = feature({ id: "fresh", kind: "metered", unit: "unit" });
const continued = feature({ id: "continued", kind: "metered", unit: "unit" });

// No defaults and no provider effects. The association is an explicit fixture fact.
const provider = {
  occupiedPlanVersions: () => Effect.succeed([]),
  synchronize: () => Effect.void,
  cleanUp: () => Effect.void,
  deleteOwnedRecords: () => Effect.void,
};

// @lat: [[subscriptions#Scheduled activation]]
// Seed accepted source facts before scheduling. Callers control later verification time.
export const seedScheduledFree = Effect.fnUntraced(function* (db: JazzDb) {
  yield* TestClock.setTime(sourceStartsAt);
  const customerId = "scheduled-free-customer";
  const subscriptionId = "sub_local";
  const stripeCustomerId = "cus_local";
  const subscriptionItemId = "si_local";
  const stripeProductId = "prod_local";
  const stripePriceId = "price_local";
  const start = new Date(sourceStartsAt);
  const scheduled = new Date(scheduledAt);
  const end = new Date(boundary);
  const versions = yield* retainCatalogVersions(db, app, {
    taxTreatment: "exclusive",
    plans: [
      plan({
        id: "paid",
        group: "main",
        price: { amount: 20, interval: "month" },
        includes: [
          fresh({ limit: 10, reset: "month", replacementPolicy: "fresh" }),
          continued({ limit: 10, reset: "month", replacementPolicy: "continue" }),
        ],
      }),
      plan({
        id: "free",
        group: "main",
        includes: [
          fresh({ limit: 5, reset: "month", replacementPolicy: "fresh" }),
          continued({ limit: 5, reset: "month", replacementPolicy: "continue" }),
        ],
      }),
    ],
  });
  const paidVersion = versions.find((version) => version.planId === "paid");
  const freeVersion = versions.find((version) => version.planId === "free");
  assert(paidVersion && freeVersion);
  const paidVersionId = paidVersion.id;
  const freeVersionId = freeVersion.id;
  yield* billingTransaction(db, (tx) =>
    tx.insert(app.synza_stripe_product, {
      planId: "paid",
      planVersionId: paidVersionId,
      stripeProductId,
      stripePriceId,
      mappingVerifiedAt: start,
      publicationScope: "acct_local:false",
      recordedAt: start,
      updatedAt: start,
    }),
  );
  yield* acceptReadyVersions(db, app, versions, (tx, version) =>
    Effect.gen(function* () {
      // Seeded mapping evidence only, not live publication or payment verification.
      const mappings = yield* tx.all(app.synza_stripe_product.where({ planVersionId: version.id }));
      assert.equal(mappings.length, 1);
      assert.equal(mappings[0]!.stripePriceId, stripePriceId);
      assert.equal(mappings[0]!.publicationScope, "acct_local:false");
      assert.deepEqual(mappings[0]!.mappingVerifiedAt, start);
    }),
  );
  yield* upsertCustomer(db, app, { id: customerId }, provider);
  const customers = yield* db.all(app.synza_customers.where({ customerId }));
  assert.equal(customers.length, 1);
  const customerRowId = customers[0]!.id;
  const source = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      yield* tx.insert(app.synza_stripe_customer, {
        customerId: customerRowId,
        stripeCustomerId,
        recordedAt: start,
        updatedAt: start,
      });
      // Terms and finite paid coverage are seeded facts. No payment verifier runs here.
      const sourceAssignmentId = yield* activatePaidAssignment(tx, app, {
        customerRowId,
        planVersionId: paidVersionId,
        sourceAssignmentId: null,
        now: start,
        verifiedCoverage: { startsAt: start, endsAt: end, verifiedAt: start },
      });
      const sourceOperation = yield* tx.insert(app.synza_stripe_subscription, {
        customerId: customerRowId,
        planVersionId: paidVersionId,
        requestedTransition: "selectPlan",
        capturedIntent: {
          planId: "paid",
          successUrl: "https://example.test/success",
          cancelUrl: "https://example.test/cancel",
        },
        outcome: "accepted",
        outcomeRecordedAt: start,
        subscriptionId,
        resultAssignmentId: sourceAssignmentId,
        appliedSubscriptionItemId: subscriptionItemId,
        appliedPriceId: stripePriceId,
        status: "active",
        cancelAtPeriodEnd: false,
        startedAt: start,
        currentPeriodStartAt: start,
        currentPeriodEndAt: end,
        recordedAt: start,
        updatedAt: start,
      });
      return { sourceAssignmentId, sourceOperationId: sourceOperation.id };
    }),
  );
  const attemptIds = ["seed-fresh", "seed-continued"] as const;
  for (const [index, featureId] of ["fresh", "continued"].entries()) {
    const result = yield* reportEffect(db, app, {
      customerId,
      featureId,
      amount: 3,
      attemptId: attemptIds[index]!,
    });
    assert.deepEqual(result, { success: true, consumed: 3n });
  }
  const reportReceipts = yield* db.all(app.synza_report_receipts.orderBy("id"));
  const requestId = crypto.randomUUID();
  yield* TestClock.setTime(scheduledAt);
  const target = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const targetAssignmentId = yield* scheduleAssignment(tx, app, {
        customerRowId,
        planVersionId: freeVersionId,
        sourceAssignmentId: source.sourceAssignmentId,
        now: scheduled,
        scheduledFor: end,
      });
      const operation = yield* tx.insert(app.synza_stripe_subscription, {
        customerId: customerRowId,
        planVersionId: freeVersionId,
        requestedTransition: "selectPlan",
        capturedIntent: {
          planId: "free",
          successUrl: "https://example.test/success",
          cancelUrl: "https://example.test/cancel",
        },
        outcome: "scheduled",
        outcomeRecordedAt: scheduled,
        sourceAssignmentId: source.sourceAssignmentId,
        resultAssignmentId: targetAssignmentId,
        sourceSubscriptionId: subscriptionId,
        preparedSourceOperationId: source.sourceOperationId,
        preparedSourceItemId: subscriptionItemId,
        preparedSourcePriceId: stripePriceId,
        preparedSourcePeriodStartsAt: new Date(sourceStartsAt),
        preparedSourcePeriodEndsAt: new Date(boundary),
        preparedSourceBillingCycleAnchorAt: new Date(sourceStartsAt),
        recordedAt: scheduled,
        updatedAt: scheduled,
      });
      const metadata = {
        [operationMetadataKey]: operation.id,
        [versionMetadataKey]: freeVersionId,
        [requestMetadataKey]: requestId,
        [transitionStepMetadataKey]: "cancelAtPeriodEnd",
      };
      yield* tx.update(app.synza_stripe_subscription, operation.id, {
        retainedRequests: [
          {
            requestId,
            outcome: "verifiedResult",
            accountId: "acct_local",
            livemode: false,
            method: "POST",
            route: `/v1/subscriptions/${subscriptionId}`,
            apiVersion: stripeApiVersion,
            parameters: { cancel_at_period_end: true, metadata },
            firstAttemptAt: scheduled.toISOString(),
            senderFinishedAt: scheduled.toISOString(),
            targetResourceId: subscriptionId,
            observedResourceId: subscriptionId,
            outcomeObservedAt: scheduled.toISOString(),
          },
        ],
      });
      return { targetAssignmentId, operationId: operation.id };
    }),
  );
  const input = {
    version: 1,
    kind: "lifecycle",
    webhookIdentities: {
      eventId: "evt_scheduled_free",
      type: "customer.subscription.updated",
      apiVersion: stripeApiVersion,
      accountId: "acct_local",
      livemode: false,
      subscriptionId,
      stripeCustomerId,
      operationId: target.operationId,
      planVersionId: freeVersionId,
    },
  } as const satisfies WebhookProcessingInput;
  return {
    customerId,
    customerRowId,
    ...source,
    ...target,
    paidVersionId,
    freeVersionId,
    requestId,
    input,
    subscriptionId,
    stripeCustomerId,
    subscriptionItemId,
    stripeProductId,
    stripePriceId,
    attemptIds,
    reportReceipts,
  };
});

export function makeScheduledFreeTransport(seed: {
  readonly operationId: string;
  readonly freeVersionId: string;
  readonly requestId: string;
  readonly subscriptionId: string;
  readonly stripeCustomerId: string;
  readonly subscriptionItemId: string;
  readonly stripeProductId: string;
  readonly stripePriceId: string;
}) {
  const metadata: Record<string, string> = {
    [operationMetadataKey]: seed.operationId,
    [versionMetadataKey]: seed.freeVersionId,
    [requestMetadataKey]: seed.requestId,
  };
  const subscription = {
    id: seed.subscriptionId,
    object: "subscription",
    customer: seed.stripeCustomerId,
    livemode: false,
    currency: "usd",
    collection_method: "charge_automatically",
    status: "active" as "active" | "canceled",
    metadata,
    pending_update: null,
    trial_start: null,
    trial_end: null,
    pause_collection: null,
    schedule: null as string | null,
    billing_cycle_anchor: sourceStartsAt / 1000,
    cancel_at_period_end: true,
    cancel_at: (boundary / 1000) as number | null,
    ended_at: null as number | null,
  };
  const item = {
    id: seed.subscriptionItemId,
    object: "subscription_item",
    subscription: seed.subscriptionId,
    quantity: 1,
    current_period_start: sourceStartsAt / 1000,
    current_period_end: boundary / 1000,
    price: {
      id: seed.stripePriceId,
      object: "price",
      product: seed.stripeProductId,
      active: true,
      livemode: false,
      currency: "usd",
      type: "recurring",
      billing_scheme: "per_unit",
      custom_unit_amount: null,
      transform_quantity: null,
      recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
      unit_amount: 2000,
      unit_amount_decimal: "2000",
      tax_behavior: "exclusive",
    },
  };
  const requests: Array<{ method: string; path: string }> = [];
  const httpClient: Stripe.HttpClient = {
    getClientName: () => "scheduled-free-read-only",
    makeRequest: async (_host, _port, path, method) => {
      requests.push({ method, path });
      if (method !== "GET") throw new Error(`Unexpected Stripe mutation: ${method} ${path}`);
      const url = new URL(path, "https://stripe.invalid");
      let data: unknown;
      if (url.pathname === "/v1/account") data = { id: "acct_local", object: "account" };
      else if (url.pathname === "/v1/balance") data = { object: "balance", livemode: false };
      else if (url.pathname === `/v1/subscriptions/${seed.subscriptionId}`) {
        await transport.beforeSubscriptionRead?.();
        data = subscription;
      } else if (
        url.pathname === "/v1/subscription_items" &&
        url.searchParams.get("subscription") === seed.subscriptionId
      ) {
        data = { object: "list", data: [item], has_more: false, url: "/v1/subscription_items" };
      } else throw new Error(`Unexpected Stripe read: ${path}`);
      const snapshot = structuredClone(data);
      return {
        getStatusCode: () => 200,
        getHeaders: () => ({}),
        getRawResponse: () => snapshot,
        toJSON: async () => snapshot,
        toStream: () => {
          throw new Error("Unexpected Stripe streaming response.");
        },
      };
    },
  };
  const transport = {
    httpClient,
    subscription,
    item,
    requests,
    beforeSubscriptionRead: undefined as (() => Promise<void>) | undefined,
    get sends() {
      return requests.length;
    },
    get mutations() {
      return requests.filter((request) => request.method !== "GET").length;
    },
  };
  return transport;
}
