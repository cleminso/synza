import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza";
import {
  acceptReadyVersions,
  billingTransaction,
  check,
  report,
  retainCatalogVersions,
  upsertCustomer,
} from "synza/effect";
import { selectSubscription } from "synza/subscription";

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
      assert.lengthOf(before.purchases, 2);
      assert.lengthOf(before.stripePurchaseExtensions, 0);
      assert.lengthOf(before.stripeCustomers, 0);
      assert.lengthOf(before.stripeInvoices, 0);
      assert.strictEqual(
        before.subscriptions.find((row) => row.phase === "assigned")!.planVersionId,
        before.purchases.find((row) => row.requestKey === "replacement")!.planVersionId,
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
      assert.lengthOf(state.purchases, 1);
      assert.lengthOf(state.stripePurchaseExtensions, 0);
      assert.strictEqual(state.purchases[0]!.requestKey, request.requestKey);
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
      const operation = state.purchases[0]!;
      // Inject retained uncertain work; acceptance alone does not prove its completion.
      yield* billingTransaction(options.db, (tx) =>
        tx.insert(app.synza_stripe_subscription, {
          purchaseId: operation.id,
          pendingRequestId: crypto.randomUUID(),
          pendingKind: "clearCancellation",
          pendingFirstAttemptAt: operation.admittedAt,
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
      const failure = new JazzError({
        operation: "update",
        cause: new Error("Injected outcome failure."),
      });
      const rejecting: JazzDb = {
        ...options.db,
        serializableTransaction: (body) =>
          options.db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              const result = yield* body(tx);
              const purchases = yield* tx.all(app.synza_purchases);
              if (purchases.some((row) => row.requestKey === "failed-outcome"))
                return yield* Effect.fail(failure);
              return result;
            }),
          ),
      };
      const error = yield* Effect.flip(
        selectSubscription(
          { ...options, db: rejecting, integration: makePurchaseIntegration(options) },
          input("first", "failed-outcome"),
        ),
      );
      assert(error instanceof JazzError);
      assert.strictEqual(error, failure);
      assert.strictEqual(error.operation, "update");
      assert.strictEqual(error.cause, failure.cause);
      assert.deepStrictEqual(yield* billingState(options.db), before);
    }),
  );
});
