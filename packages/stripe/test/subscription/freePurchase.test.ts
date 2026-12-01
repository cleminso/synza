import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import { feature, plan } from "synza";
import {
  acceptReadyVersions,
  billingTransaction,
  check,
  report,
  retainCatalogVersions,
  SynzaError,
  upsertCustomer,
} from "synza/effect";
import { selectSubscription } from "synza/subscription";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { makePurchaseIntegration } from "#subscription/purchase.binding.ts";
import { subscribe } from "#subscription/subscribe.command.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

const messages = feature({ id: "messages", kind: "metered", unit: "message" });
const customerId = "free-purchase-customer";
const noPaidEvidence = () => Effect.die(new Error("Free offers require no paid mapping."));
// Setup occurs before any purchase. This double supplies no remote behavior.
const provider = {
  occupiedPlanVersions: () => Effect.succeed([]),
  synchronize: () => Effect.die(new Error("Unexpected provider synchronization.")),
  cleanUp: () => Effect.die(new Error("Unexpected provider cleanup.")),
  deleteOwnedRecords: () => Effect.die(new Error("Unexpected provider deletion.")),
};
const input = (planId: string, requestKey: string) => ({
  customerId,
  planId,
  requestKey,
  successUrl: "https://app.example.com/success",
  cancelUrl: "https://app.example.com/cancel",
});

const seed = Effect.fnUntraced(function* () {
  const db = yield* openWebhookStore();
  const versions = yield* retainCatalogVersions(db, app, {
    plans: [
      plan({
        id: "first",
        group: "main",
        includes: [messages({ limit: 10, reset: "year" })],
      }),
      plan({
        id: "second",
        group: "main",
        includes: [messages({ limit: 20, reset: "year", replacementPolicy: "continue" })],
      }),
    ],
  });
  yield* acceptReadyVersions(db, app, versions, noPaidEvidence);
  yield* upsertCustomer(db, app, { id: customerId }, provider);
  // No credentials: a local purchase must complete without provider execution.
  return { db, tables: app, approvedReturnOrigins: ["https://app.example.com"] };
});

describe("provider-free purchase acceptance", () => {
  // @lat: [[purchases#Reentry and replay]]
  // @lat: [[allowances#Replacement policies]]
  it.live("replays captured Free replacement after publication without granting again", () =>
    Effect.gen(function* () {
      const options = yield* seed();
      let notifications = 0;
      const configured = {
        ...options,
        on: {
          "customer.updated": () => {
            notifications++;
          },
        },
      };
      yield* subscribe(configured, input("first", "initial"));
      yield* report(options.db, app, {
        customerId,
        featureId: "messages",
        attemptId: "used",
        amount: 3,
      });
      const result = yield* subscribe(configured, input("second", "replacement"));
      assert.strictEqual(result.status, "accepted");
      assert.deepStrictEqual(
        yield* check(options.db, app, {
          customerId,
          featureId: "messages",
        }),
        { allowed: true, balance: { remaining: 17n } },
      );
      const successor = yield* retainCatalogVersions(options.db, app, {
        plans: [
          plan({
            id: "second",
            group: "main",
            includes: [messages({ limit: 100, reset: "year" })],
          }),
        ],
      });
      yield* acceptReadyVersions(options.db, app, successor, noPaidEvidence);
      const before = yield* billingState(options.db);
      assert.deepStrictEqual(yield* subscribe(configured, input("second", "replacement")), result);
      assert.deepStrictEqual(yield* billingState(options.db), before);
      assert.strictEqual(notifications, 2);
      assert.lengthOf(before.stripeSubscriptions, 2);
      assert.lengthOf(before.stripeCustomers, 0);
      assert.lengthOf(before.stripeInvoices, 0);
      assert.strictEqual(
        before.subscriptions.find((row) => row.phase === "assigned")!.planVersionId,
        before.stripeSubscriptions.find((row) => row.requestKey === "replacement")!.planVersionId,
      );
      assert.notStrictEqual(
        before.subscriptions.find((row) => row.phase === "assigned")!.planVersionId,
        successor[0]!.id,
      );
    }),
  );

  // @lat: [[storage#Purchase admission]]
  it.live("accepts concurrent identical requests once, including their callback", () =>
    Effect.gen(function* () {
      const options = yield* seed();
      let notifications = 0;
      const configured = {
        ...options,
        on: {
          "customer.updated": () => {
            notifications++;
          },
        },
      };
      const request = input("first", "shared-key");
      const results = yield* Effect.all(
        [subscribe(configured, request), subscribe(configured, request)],
        { concurrency: "unbounded" },
      );
      assert.deepStrictEqual(results[0], results[1]);
      assert.strictEqual(results[0]!.status, "accepted");
      const state = yield* billingState(options.db);
      assert.lengthOf(state.subscriptions, 1);
      assert.lengthOf(state.entitlements, 1);
      assert.lengthOf(state.stripeSubscriptions, 1);
      assert.strictEqual(state.stripeSubscriptions[0]!.requestKey, request.requestKey);
      assert.strictEqual(notifications, 1);
    }),
  );

  // @lat: [[subscriptions#Purchase occupancy]]
  // @lat: [[stripeExecution#Completion and recovery]]
  it.live("keeps unresolved provider-step occupancy even after business acceptance", () =>
    Effect.gen(function* () {
      const options = yield* seed();
      yield* subscribe(options, input("first", "initial"));
      const state = yield* billingState(options.db);
      const operation = state.stripeSubscriptions[0]!;
      // Inject retained uncertain work; acceptance alone does not prove its completion.
      yield* billingTransaction(options.db, (tx) =>
        tx.update(app.synza_stripe_subscription, operation.id, {
          accountId: "acct_local",
          livemode: false,
          retainedRequests: [
            {
              requestId: crypto.randomUUID(),
              outcome: "unresolved",
              step: "clearCancellation",
              accountId: "acct_local",
              livemode: false,
              method: "POST",
              route: "/v1/subscriptions/sub_unresolved",
              apiVersion: stripeApiVersion,
              parameters: { cancel_at_period_end: false },
              firstAttemptAt: operation.recordedAt.toISOString(),
            },
          ],
        }),
      );
      const before = yield* billingState(options.db);
      const error = yield* Effect.flip(subscribe(options, input("second", "different-key")));
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(options.db), before);
    }),
  );

  // @lat: [[storage#Purchase admission]]
  it.live("rejects assignment and allowance writes when purchase-outcome persistence fails", () =>
    Effect.gen(function* () {
      const options = yield* seed();
      const before = yield* billingState(options.db);
      const failure = new SynzaError({
        code: "INTERNAL_ERROR",
        message: "Injected outcome failure.",
      });
      const integration = {
        ...makePurchaseIntegration(options),
        insert: () => Effect.fail(failure),
      };
      const error = yield* Effect.flip(
        selectSubscription({ ...options, integration }, input("first", "failed-outcome")),
      );
      assert.strictEqual(error, failure);
      assert.deepStrictEqual(yield* billingState(options.db), before);
    }),
  );
});
