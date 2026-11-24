import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type Stripe from "stripe";
import { SynzaError } from "synza";
import { consumeSubscriptionUpdate } from "../../src/webhook/consumeSubscriptionUpdate.ts";
import { receiveWebhookEvent } from "../../src/webhook/receiveWebhookEvent.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { billingState, openWebhookStore, processingInput } from "../fixtures/webhook.fixture.ts";

// @lat: [[stripeExecution#Processing and recovery decisions]]
describe("Webhook processing ownership", () => {
  it.effect("rejects a replaced claim before provider calls, billing changes, or callbacks", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const { eventRowId } = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      // Claims are fixture facts; the claim/reclaim runtime is not under test.
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, eventRowId, {
          status: "processing",
          claimId: "original-claim",
          claimedAt: new Date(2_000),
          nextAttemptAt: null,
          attemptCount: 1,
          updatedAt: new Date(2_000),
        }),
      );
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, eventRowId, {
          claimId: "replacement-claim",
          claimedAt: new Date(3_000),
          attemptCount: 2,
          updatedAt: new Date(3_000),
        }),
      );
      const before = yield* billingState(db);
      let sends = 0;
      let callbacks = 0;
      // Rejecting transport double: no real credentials or network requests.
      const httpClient: Stripe.HttpClient = {
        getClientName: () => "rejecting-test-transport",
        makeRequest: () => {
          sends++;
          return Promise.reject(new Error("Unexpected provider request."));
        },
      };
      yield* TestClock.setTime(4_000);
      const error = yield* Effect.flip(
        consumeSubscriptionUpdate(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient },
            on: {
              "customer.updated": () => {
                callbacks++;
              },
              "*": () => {
                callbacks++;
              },
            },
          },
          { eventRowId, claimId: "original-claim" },
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.strictEqual(sends, 0);
      assert.strictEqual(callbacks, 0);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );
});
