import { assert, describe, it } from "@effect/vitest";
import { Cause, Clock, Deferred, Effect, Exit, Fiber, Logger, Predicate, Stream } from "effect";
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
        sleep: (duration) =>
          Deferred.succeed(sleeping, undefined).pipe(Effect.andThen(clock.sleep(duration))),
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
  it.effect(
    "discovers receipts present before startup and blocks missing evidence without provider work",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        providerRequests.length = 0;
        const options = processorOptions(db);
        const receipt = yield* receiveWebhookEvent(options, processingInput);
        const processor = yield* makeStripeProcessor(options);
        yield* startSynzaRuntime(processor);
        yield* Stream.runHead(
          db
            .stream(app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }))
            .pipe(Stream.filter((rows) => rows[0]?.status === "blocked")),
        );
        const rows = yield* db.all(
          app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }),
        );
        assert.strictEqual(rows[0]!.status, "blocked");
        assert.strictEqual(rows[0]!.attemptCount, 1);
        assert.strictEqual(rows[0]!.blockedReason, "evidence_unavailable");
        assert.isNull(rows[0]!.processedAt);
        assert.deepStrictEqual(rows[0]!.processingInput, processingInput);
        assert.isEmpty(providerRequests);
      }),
  );

  it.effect.each([1, 2] as const)(
    "rejects startup after five scans that fail on discovery read %s",
    (failedRead) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(100_000);
        const db = yield* openWebhookStore();
        providerRequests.length = 0;
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
        const failed = yield* Effect.forEach([0, 1, 2, 3, 4], () => Deferred.make<void>());
        let reads = 0;
        let transactions = 0;
        const unavailable: JazzDb = {
          ...db,
          all: (query) => {
            reads++;
            if (reads % failedRead === 0)
              return Deferred.succeed(failed[reads / failedRead - 1]!, undefined).pipe(
                Effect.andThen(
                  Effect.fail(new JazzError({ operation: "all", cause: "unavailable" })),
                ),
              );
            return db.all(query);
          },
          serializableTransaction: (body) => {
            transactions++;
            return db.serializableTransaction(body);
          },
        };
        const processor = yield* makeStripeProcessor(processorOptions(unavailable));
        const startup = yield* startSynzaRuntime(processor).pipe(Effect.exit, Effect.forkChild);
        // Native reads suspend on Promises. Gate each scan before advancing its retry wait.
        for (const [index, delay] of [1, 2, 4, 8].entries()) {
          yield* Deferred.await(failed[index]!);
          assert.isUndefined(
            startup.pollUnsafe(),
            "A read failure must use the remaining scan budget.",
          );
          yield* TestClock.adjust(`${delay} seconds`);
        }
        yield* Deferred.await(failed[4]!);
        const result = yield* Fiber.join(startup);
        assert.isTrue(Exit.isFailure(result));
        assert.strictEqual(processor.isAvailable?.(), false);
        if (Exit.isSuccess(result)) return;
        const error = result.cause.reasons.find((reason) => reason._tag === "Fail");
        assert.strictEqual(
          error?._tag === "Fail" ? error.error.code : undefined,
          "SERVICE_UNAVAILABLE",
        );
        assert.strictEqual(reads, 5 * failedRead);
        assert.strictEqual(transactions, 0);
        const row = (yield* db.all(
          app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }),
        ))[0]!;
        assert.strictEqual(row.status, "pending");
        assert.strictEqual(row.attemptCount, 0);
        assert.isNull(row.claimId);
        assert.deepStrictEqual(row.processingInput, processingInput);
        assert.isEmpty(providerRequests);
      }),
  );

  // @lat: [[stripeExecution#Processing and recovery decisions]]
  it.effect("recovers startup discovery before claiming retained work", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(100_000);
      const db = yield* openWebhookStore();
      providerRequests.length = 0;
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      const failed = yield* Deferred.make<void>();
      let reads = 0;
      let transactions = 0;
      const recovering: JazzDb = {
        ...db,
        all: (query) => {
          reads++;
          if (reads === 2)
            return Deferred.succeed(failed, undefined).pipe(
              Effect.andThen(
                Effect.fail(new JazzError({ operation: "all", cause: "read unavailable" })),
              ),
            );
          return db.all(query);
        },
        serializableTransaction: (body) => {
          transactions++;
          return db.serializableTransaction(body);
        },
      };
      const processor = yield* makeStripeProcessor(processorOptions(recovering));
      assert.strictEqual(processor.isAvailable?.(), false);
      const startup = yield* startSynzaRuntime(processor).pipe(Effect.forkChild);
      yield* Deferred.await(failed);
      yield* TestClock.adjust(0);
      assert.isUndefined(startup.pollUnsafe());
      assert.strictEqual(processor.isAvailable?.(), false);
      assert.strictEqual(transactions, 0, "A partial scan cannot authorize a claim or write.");
      const pending = (yield* db.all(
        app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }),
      ))[0]!;
      assert.strictEqual(pending.status, "pending");
      assert.strictEqual(pending.attemptCount, 0);
      assert.isEmpty(providerRequests);
      yield* TestClock.adjust("1 second");
      const runtime = yield* Fiber.join(startup);
      assert.strictEqual(processor.isAvailable?.(), true);
      yield* Stream.runHead(
        db
          .stream(app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }))
          .pipe(Stream.filter((rows) => rows[0]?.status === "blocked")),
      );
      yield* runtime.guard(Effect.void);
      const row = (yield* db.all(
        app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }),
      ))[0]!;
      assert.strictEqual(row.attemptCount, 1);
      assert.strictEqual(row.blockedReason, "evidence_unavailable");
      assert.deepStrictEqual(row.processingInput, processingInput);
      assert.isEmpty(providerRequests);
    }),
  );

  it.effect(
    "keeps running recovery beyond five failures and restores admission after a complete scan",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(100_000);
        const db = yield* openWebhookStore();
        providerRequests.length = 0;
        const messages: unknown[] = [];
        const logger = Logger.make((entry) => {
          messages.push(entry.message);
        });
        let failuresRemaining = 0;
        let reads = 0;
        let transactions = 0;
        const recovering: JazzDb = {
          ...db,
          all: (query) => {
            reads++;
            if (failuresRemaining > 0 && reads % 2 === 0) {
              failuresRemaining--;
              return Effect.fail(
                new JazzError({ operation: "all", cause: "private read failure" }),
              );
            }
            return db.all(query);
          },
          serializableTransaction: (body) => {
            transactions++;
            return db.serializableTransaction(body);
          },
        };
        const processor = yield* makeStripeProcessor(processorOptions(recovering));
        const clock = yield* Clock.Clock;
        let idle = yield* Deferred.make<void>();
        let waiting = yield* Deferred.make<void>();
        const pollingClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeMillis: clock.currentTimeMillis,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          currentTimeNanos: clock.currentTimeNanos,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          sleep: (duration) =>
            Effect.suspend(() => {
              // An available processor enters idle waiting only after both native
              // reads succeed. The initial ready latch cannot signal later recovery.
              if (processor.isAvailable?.()) Deferred.doneUnsafe(idle, Effect.void);
              Deferred.doneUnsafe(waiting, Effect.void);
              return clock.sleep(duration);
            }),
        };
        const runtime = yield* startSynzaRuntime(processor).pipe(
          Effect.provideService(Clock.Clock, pollingClock),
          Effect.provide(Logger.layer([logger])),
        );
        yield* Deferred.await(idle);
        let executions = 0;
        const handler = runtime.guardHandler(() =>
          Effect.sync(() => {
            executions++;
            return new Response(null, { status: 202 });
          }),
        );
        const request = new Request("https://app.example/synza/webhook");
        // A complete scan resets backoff and diagnostic escalation for the next outage.
        for (let outage = 0; outage < 2; outage++) {
          const input = {
            ...processingInput,
            webhookIdentities: {
              ...processingInput.webhookIdentities,
              eventId: `evt_outage_${outage}`,
            },
          };
          const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
          const transactionsBefore = transactions;
          idle = yield* Deferred.make<void>();
          waiting = yield* Deferred.make<void>();
          reads = 0;
          failuresRemaining = 6;
          yield* TestClock.adjust("1 second");
          yield* Deferred.await(waiting);
          assert.lengthOf(messages, outage, "The first failed scan must not escalate.");
          assert.strictEqual(
            (yield* Effect.flip(runtime.guard(Effect.sync(() => ++executions)))).code,
            "SERVICE_UNAVAILABLE",
          );
          assert.strictEqual((yield* handler(request)).status, 503);
          assert.strictEqual(executions, outage * 2);
          for (const [index, delay] of [1, 2, 4, 8, 8, 8].entries()) {
            waiting = yield* Deferred.make<void>();
            yield* TestClock.adjust(`${delay} seconds`);
            yield* Deferred.await(waiting);
            assert.lengthOf(
              messages,
              outage + (index >= 3 ? 1 : 0),
              "Escalate only at the fifth consecutive failed scan, once per outage.",
            );
            if (index === 3) {
              assert.deepStrictEqual(
                messages,
                Array.from({ length: outage + 1 }, () => [
                  "Billing discovery remains unavailable; read-only recovery continues.",
                ]),
              );
            }
            if (index < 5) {
              assert.strictEqual(
                (yield* Effect.flip(runtime.guard(Effect.void))).code,
                "SERVICE_UNAVAILABLE",
              );
              assert.strictEqual((yield* handler(request)).status, 503);
              assert.strictEqual(transactions, transactionsBefore);
              const row = (yield* db.all(
                app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }),
              ))[0]!;
              assert.strictEqual(row.status, "pending");
              assert.strictEqual(row.attemptCount, 0);
              assert.deepStrictEqual(row.processingInput, input);
            }
          }
          yield* Deferred.await(idle);
          assert.strictEqual(yield* runtime.guard(Effect.sync(() => ++executions)), outage * 2 + 1);
          assert.strictEqual((yield* handler(request)).status, 202);
          const row = (yield* db.all(
            app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }),
          ))[0]!;
          assert.strictEqual(row.status, "blocked");
          assert.strictEqual(row.attemptCount, 1);
          assert.isEmpty(providerRequests);
        }
        assert.strictEqual(executions, 4);
        assert.lengthOf(messages, 2, "Escalate once per outage, not on every capped retry.");
        assert.notInclude(JSON.stringify(messages), "private read failure");
      }),
  );

  it.effect.each(["startup", "running"] as const)(
    "stop wakes %s discovery backoff and never scans or claims again",
    (stage) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const failed = yield* Deferred.make<void>();
        let reads = 0;
        let failReads = stage === "startup";
        const unavailable: JazzDb = {
          ...db,
          all: (query) => {
            if (!failReads) return db.all(query);
            reads++;
            return Deferred.succeed(failed, undefined).pipe(
              Effect.andThen(
                Effect.fail(new JazzError({ operation: "all", cause: "read unavailable" })),
              ),
            );
          },
        };
        const processor = yield* makeStripeProcessor(processorOptions(unavailable));
        const worker = yield* processor.run.pipe(Effect.forkChild);
        if (stage === "running") {
          yield* processor.ready;
          failReads = true;
          yield* TestClock.adjust("1 second");
        }
        yield* Deferred.await(failed);
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
        yield* TestClock.adjust(0);
        if (stage === "running") {
          for (const delay of [1, 2, 4, 8, 8]) {
            yield* TestClock.adjust(`${delay} seconds`);
            assert.isUndefined(worker.pollUnsafe(), "Running recovery must not exhaust.");
          }
        }
        assert.isUndefined(worker.pollUnsafe());
        processor.stop();
        assert.strictEqual(processor.isAvailable?.(), false);
        assert.isTrue(Exit.isSuccess(yield* Fiber.await(worker)));
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(processor.isAvailable?.(), false);
        assert.strictEqual(reads, stage === "startup" ? 1 : 6);
        const row = (yield* db.all(
          app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }),
        ))[0]!;
        assert.strictEqual(row.status, "pending");
        assert.strictEqual(row.attemptCount, 0);
      }),
  );

  it.effect.each(["otherOperation", "defect", "interruption"] as const)(
    "does not retry discovery %s",
    (kind) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        let reads = 0;
        const failure = new JazzError({
          operation: "update",
          cause: "not a discovery read failure",
        });
        const unavailable: JazzDb = {
          ...db,
          all: () => {
            reads++;
            return kind === "defect"
              ? Effect.die(new JazzError({ operation: "all", cause: "read defect" }))
              : kind === "interruption"
                ? Effect.interrupt
                : Effect.fail(failure);
          },
        };
        const processor = yield* makeStripeProcessor(processorOptions(unavailable));
        const worker = yield* processor.run.pipe(Effect.forkChild);
        const result = yield* Fiber.await(worker);
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result)) {
          if (kind === "defect") assert.isTrue(Cause.hasDies(result.cause));
          else if (kind === "interruption") assert.isTrue(Cause.hasInterrupts(result.cause));
          else assert.isTrue(Cause.hasFails(result.cause));
        }
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(reads, 1);
      }),
  );

  it.effect.each(["claim", "failurePersistence"] as const)(
    "does not retry uncertain %s or replace the retained receipt",
    (boundary) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(100_000);
        const db = yield* openWebhookStore();
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
        providerRequests.length = 0;
        let transactions = 0;
        let failureWrites = 0;
        const uncertain: JazzDb = {
          ...db,
          serializableTransaction: (body) => {
            transactions++;
            if (boundary === "claim")
              return Effect.fail(
                new JazzError({ operation: "update", cause: "acceptance unavailable" }),
              );
            return db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, options) {
                  if (
                    id === receipt.eventRowId &&
                    Predicate.hasProperty(data, "status") &&
                    data.status === "blocked"
                  ) {
                    failureWrites++;
                    return yield* Effect.fail(
                      new JazzError({ operation: "update", cause: "acceptance unavailable" }),
                    );
                  }
                  yield* tx.update(table, id, data, options);
                }),
              }),
            );
          },
        };
        const processor = yield* makeStripeProcessor(processorOptions(uncertain));
        const result = yield* processor.run.pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(result));
        const completedTransactions = transactions;
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(transactions, completedTransactions);
        if (boundary === "claim") assert.strictEqual(transactions, 1);
        assert.strictEqual(failureWrites, boundary === "claim" ? 0 : 1);
        const rows = yield* db.all(app.synza_stripe_webhook_event.orderBy("id"));
        assert.lengthOf(rows, 1);
        const row = rows[0]!;
        assert.strictEqual(row.id, receipt.eventRowId);
        assert.strictEqual(row.status, boundary === "claim" ? "pending" : "processing");
        assert.strictEqual(row.attemptCount, boundary === "claim" ? 0 : 1);
        if (boundary === "failurePersistence") assert.isString(row.claimId);
        else assert.isNull(row.claimId);
        assert.isNull(row.processedAt);
        assert.deepStrictEqual(row.processingInput, processingInput);
        assert.isEmpty(providerRequests);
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
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              update: Effect.fnUntraced(function* (table, id, data, options) {
                if (
                  !replacementClaimId &&
                  id === receipt.eventRowId &&
                  Predicate.hasProperty(data, "status") &&
                  data.status === "blocked"
                ) {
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
            }),
          ),
      };
      const processor = yield* makeStripeProcessor(processorOptions(competing));
      const runtime = yield* startSynzaRuntime(processor);
      yield* Deferred.await(reclaimed);
      const next = yield* receiveWebhookEvent(
        { db, tables: app },
        {
          ...processingInput,
          webhookIdentities: { ...processingInput.webhookIdentities, eventId: "evt_after_reclaim" },
        },
      );
      yield* TestClock.adjust("1 second");
      yield* runtime.guard(Effect.void);
      yield* Stream.runHead(
        db
          .stream(app.synza_stripe_webhook_event.where({ id: next.eventRowId }))
          .pipe(Stream.filter((rows) => rows[0]?.status === "blocked")),
      );
      yield* runtime.guard(Effect.void);
      const original = (yield* db.all(
        app.synza_stripe_webhook_event.where({ id: receipt.eventRowId }),
      ))[0]!;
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
      assert.strictEqual(processor.isAvailable?.(), true);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* original.guard(Effect.succeed("available")), "available");
    }),
  );
});
