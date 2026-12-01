import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import {
  claimWebhookEvent,
  recordWebhookFailure,
  webhookClaimLeaseMilliseconds,
  webhookRetryDelayMilliseconds,
} from "#webhook/attempts.ts";
import { discoverWebhookWork } from "#webhook/discoverWebhookWork.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import { billingState, openWebhookStore, processingInput } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

describe("Indexed webhook discovery", () => {
  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect("discovers a safe pending retry only when due without consuming an attempt", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      const claim = yield* claimWebhookEvent(options, receipt);
      assert.isNotNull(claim);
      yield* recordWebhookFailure(options, { ...claim!, failure: "transient_read_failure" });
      const pending = yield* billingState(db);
      const row = pending.webhookEvents[0]!;
      assert.strictEqual(row.status, "pending");
      assert.strictEqual(row.attemptCount, 1);
      assert.isNull(row.blockedReason);
      assert.isFalse(Object.hasOwn(row, "error"));
      assert.deepStrictEqual(row.nextAttemptAt, new Date(1_000 + webhookRetryDelayMilliseconds));
      yield* TestClock.setTime(1_000 + webhookRetryDelayMilliseconds - 1);
      assert.isEmpty(yield* discoverWebhookWork(options));
      assert.isNull(yield* claimWebhookEvent(options, receipt));
      assert.deepStrictEqual(yield* billingState(db), pending);
      yield* TestClock.setTime(1_000 + webhookRetryDelayMilliseconds);
      assert.deepStrictEqual(
        (yield* discoverWebhookWork(options)).map((candidate) => candidate.id),
        [receipt.eventRowId],
      );
      assert.deepStrictEqual(yield* billingState(db), pending);
    }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect(
    "includes due and expired work at equality, but excludes future and terminal work",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const db = yield* openWebhookStore();
        const options = { db, tables: app };
        const receipts: { eventRowId: string; duplicate: boolean }[] = [];
        for (let index = 0; index < 5; index++) {
          receipts.push(
            yield* receiveWebhookEvent(options, {
              ...processingInput,
              eventId: `evt_${index}`,
            }),
          );
        }
        yield* claimWebhookEvent(options, receipts[0]!);
        yield* claimWebhookEvent(options, receipts[1]!);
        const now = 1_000 + webhookClaimLeaseMilliseconds;
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_stripe_webhook_event, receipts[1]!.eventRowId, {
              claimedAt: new Date(1_001),
            });
            yield* tx.update(app.synza_stripe_webhook_event, receipts[2]!.eventRowId, {
              nextAttemptAt: new Date(now),
            });
            yield* tx.update(app.synza_stripe_webhook_event, receipts[3]!.eventRowId, {
              nextAttemptAt: new Date(now + 1),
            });
            yield* tx.update(app.synza_stripe_webhook_event, receipts[4]!.eventRowId, {
              status: "blocked",
              nextAttemptAt: null,
              blockedReason: "processing_failed",
            });
          }),
        );
        yield* TestClock.setTime(now);
        const candidates = yield* discoverWebhookWork(options);
        assert.sameMembers(
          candidates.map((row) => row.id),
          [receipts[0]!.eventRowId, receipts[2]!.eventRowId],
        );
      }),
  );

  it.effect("does not lose equal-time candidates across bounded batches", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      for (let index = 0; index < 35; index++) {
        yield* receiveWebhookEvent(options, {
          ...processingInput,
          eventId: `evt_batch_${index}`,
        });
      }
      const first = yield* discoverWebhookWork(options);
      assert.lengthOf(first, 32);
      for (const row of first) yield* claimWebhookEvent(options, { eventRowId: row.id });
      const second = yield* discoverWebhookWork(options);
      assert.lengthOf(second, 3);
      assert.isFalse(second.some((row) => first.some((previous) => previous.id === row.id)));
    }),
  );
});
