import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import { claimWebhookEvent, webhookClaimLeaseMilliseconds } from "#webhook/attempts.ts";
import { discoverWebhookWork } from "#webhook/discoverWebhookWork.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import { openWebhookStore, processingInput } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

describe("Indexed webhook discovery", () => {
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
              webhookIdentities: { ...processingInput.webhookIdentities, eventId: `evt_${index}` },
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
          webhookIdentities: {
            ...processingInput.webhookIdentities,
            eventId: `evt_batch_${index}`,
          },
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
