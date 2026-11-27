import { assert, describe, it } from "@effect/vitest";
import { Clock, Deferred, Effect, Exit, Fiber, Predicate, Stream } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";
import { startSynzaRuntime } from "../../../synza/src/setup/synza.runtime.ts";
import { makeStripeProcessor } from "../../src/setup/stripe.processor.ts";
import { receiveWebhookEvent } from "../../src/webhook/receiveEvent.ts";
import { claimWebhookEvent, webhookClaimLeaseMilliseconds } from "../../src/webhook/attempts.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { openWebhookStore, processingInput } from "../fixtures/billing.fixture.ts";

const providerRequests: string[] = [];
const httpClient: Stripe.HttpClient = {
  getClientName: () => "forbidden-provider-work",
  makeRequest: async (_host, _port, path) => {
    providerRequests.push(path);
    throw new Error("Provider work is forbidden in this fixture.");
  },
};
const processorOptions = (db: JazzDb) => ({
  db,
  tables: app,
  apiKey: "unused_test_key",
  returnUrlBase: "https://app.example",
  approvedReturnOrigins: ["https://app.example"],
  stripeConfig: { httpClient, maxNetworkRetries: 0 },
});

describe("Stripe processor lifecycle", () => {
  it.effect("wakes an idle processor on stop without advancing the polling clock", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const sleeping = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      const pollingClock: Clock.Clock = {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeMillis: clock.currentTimeMillis,
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => Deferred.succeed(sleeping, undefined).pipe(
          Effect.andThen(clock.sleep(duration)),
        ),
      };
      const processor = yield* makeStripeProcessor(processorOptions(db));
      const worker = yield* processor.run.pipe(
        Effect.provideService(Clock.Clock, pollingClock),
        Effect.forkChild,
      );
      yield* processor.ready;
      yield* Deferred.await(sleeping);
      processor.stop();
      assert.isTrue(Exit.isSuccess(yield* Fiber.await(worker)));
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      yield* TestClock.adjust("1 second");
      const rows = yield* db.all(app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }));
      assert.strictEqual(rows[0]!.status, "pending");
      assert.strictEqual(rows[0]!.attemptCount, 0);
    }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect("discovers receipts present before startup and blocks missing evidence without provider work", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      providerRequests.length = 0;
      const options = processorOptions(db);
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      const processor = yield* makeStripeProcessor(options);
      yield* startSynzaRuntime(processor);
      yield* Stream.runHead(db.stream(app.synza_stripe_webhook_event.where({ id: receipt.eventRowId })).pipe(
        Stream.filter((rows) => rows[0]?.status === "blocked"),
      ));
      const rows = yield* db.all(app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }));
      assert.strictEqual(rows[0]!.status, "blocked");
      assert.strictEqual(rows[0]!.attemptCount, 1);
      assert.strictEqual(rows[0]!.blockedReason, "evidence_unavailable");
      assert.isNull(rows[0]!.processedAt);
      assert.deepStrictEqual(rows[0]!.processingInput, processingInput);
      assert.isEmpty(providerRequests);
    }),
  );

  it.effect("rejects startup when discovery fails", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const unavailable: JazzDb = {
        ...db,
        all: () => Effect.fail(new JazzError({ operation: "all", cause: "unavailable" })),
      };
      const processor = yield* makeStripeProcessor(processorOptions(unavailable));
      const error = yield* Effect.flip(startSynzaRuntime(processor));
      assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
      assert.isEmpty(yield* db.all(app.synza_stripe_webhook_event.orderBy("id")));
    }),
  );

  it.effect("continues processing when a reclaim wins during failure recording", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(100_000);
      const db = yield* openWebhookStore();
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      const reclaimed = yield* Deferred.make<void>();
      let replacementClaimId: string | undefined;
      const competing: JazzDb = {
        ...db,
        serializableTransaction: (body) => db.serializableTransaction((tx) => body({
          ...tx,
          update: Effect.fnUntraced(function* (table, id, data, options) {
            if (!replacementClaimId && id === receipt.eventRowId &&
              Predicate.hasProperty(data, "status") && data.status === "blocked") {
              yield* TestClock.adjust(webhookClaimLeaseMilliseconds);
              const replacement = yield* claimWebhookEvent({ db, tables: app }, receipt).pipe(
                Effect.mapError((cause) => new JazzError({ operation: "update", cause })),
              );
              assert.isNotNull(replacement);
              replacementClaimId = replacement!.claimId;
              yield* Deferred.succeed(reclaimed, undefined);
            }
            yield* tx.update(table, id, data, options);
          }),
        })),
      };
      const processor = yield* makeStripeProcessor(processorOptions(competing));
      const runtime = yield* startSynzaRuntime(processor);
      yield* Deferred.await(reclaimed);
      const next = yield* receiveWebhookEvent({ db, tables: app }, {
        ...processingInput,
        webhookIdentities: { ...processingInput.webhookIdentities, eventId: "evt_after_reclaim" },
      });
      yield* TestClock.adjust("1 second");
      yield* runtime.guard(Effect.void);
      yield* Stream.runHead(db.stream(app.synza_stripe_webhook_event.where({ id: next.eventRowId })).pipe(
        Stream.filter((rows) => rows[0]?.status === "blocked"),
      ));
      yield* runtime.guard(Effect.void);
      const original = (yield* db.all(app.synza_stripe_webhook_event.where({ id: receipt.eventRowId })))[0]!;
      assert.strictEqual(original.status, "processing");
      assert.strictEqual(original.claimId, replacementClaimId);
      assert.strictEqual(original.attemptCount, 2);
      assert.isNull(original.processedAt);
    }),
  );

  it.effect("rejects a second run without stopping the original worker", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const processor = yield* makeStripeProcessor(processorOptions(db));
      const original = yield* startSynzaRuntime(processor);
      const error = yield* Effect.flip(startSynzaRuntime(processor));
      assert.strictEqual(error.code, "CONFLICT");
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* original.guard(Effect.succeed("available")), "available");
    }),
  );
});
