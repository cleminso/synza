import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type Stripe from "stripe";
import { SynzaError } from "synza";
import { consumeSubscriptionUpdate } from "../../src/webhook/consumeSubscriptionUpdate.ts";
import { receiveWebhookEvent } from "../../src/webhook/receiveWebhookEvent.ts";
import {
  claimWebhookEvent,
  webhookClaimLeaseMilliseconds,
} from "../../src/webhook/webhookAttempts.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { billingState, openWebhookStore, processingInput } from "../fixtures/webhook.fixture.ts";

// @lat: [[stripeExecution#Processing and recovery decisions]]
describe("Webhook processing ownership", () => {
  it.effect("rejects a replaced claim before provider calls, billing changes, or callbacks", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const { eventRowId } = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      const original = yield* claimWebhookEvent({ db, tables: app }, { eventRowId });
      assert.isNotNull(original);
      yield* TestClock.setTime(1_000 + webhookClaimLeaseMilliseconds);
      const replacement = yield* claimWebhookEvent({ db, tables: app }, { eventRowId });
      assert.isNotNull(replacement);
      assert.notStrictEqual(replacement!.claimId, original!.claimId);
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
          original!,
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
