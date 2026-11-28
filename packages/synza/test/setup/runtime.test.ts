import { assert, describe, it } from "@effect/vitest";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Logger, Scope } from "effect";
import { TestClock } from "effect/testing";
import { SynzaError } from "synza/effect";
import { startSynzaRuntime } from "../../src/setup/synza.runtime.ts";

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
describe("Synza runtime startup", () => {
  it.effect("runs admitted work with caller services rather than startup services", () =>
    Effect.gen(function* () {
      const callerValue = Context.Service<{ readonly value: string }>("test/synza-caller-value");
      const stopGate = yield* Deferred.make<void>();
      const runtime = yield* startSynzaRuntime({
        run: Deferred.await(stopGate),
        ready: Effect.void,
        stop: () => { Deferred.doneUnsafe(stopGate, Effect.void); },
      }).pipe(Effect.provideService(callerValue, { value: "startup" }));
      const result = yield* runtime.guard(callerValue).pipe(
        Effect.provideService(callerValue, { value: "caller" }),
      );
      assert.strictEqual(result.value, "caller");
    }),
  );

  it.effect("keeps admitted work caller-owned while shutdown waits for an active worker step", () =>
    Effect.gen(function* () {
      const scope = yield* Effect.acquireRelease(Scope.make(), (owned) => Scope.close(owned, Exit.void));
      const entered = yield* Deferred.make<void>();
      const workerEntered = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const releaseWorker = yield* Deferred.make<void>();
      const releaseOperation = yield* Deferred.make<void>();
      let executions = 0;
      const runtime = yield* startSynzaRuntime({
        run: Effect.uninterruptible(
          Deferred.succeed(workerEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseWorker))),
        ),
        ready: Effect.void,
        stop: () => { Deferred.doneUnsafe(stopped, Effect.void); },
      }).pipe(Scope.provide(scope));
      const host = yield* runtime.guard(
        Effect.gen(function* () {
          executions++;
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(releaseOperation);
          return "accepted";
        }),
      ).pipe(
        Effect.exit,
        Effect.forkChild,
      );
      yield* Effect.gen(function* () {
        yield* Deferred.await(entered);
        yield* Deferred.await(workerEntered);
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.exit, Effect.forkChild);
        yield* Deferred.await(stopped);
        yield* TestClock.adjust("10 seconds");
        assert.isUndefined(closing.pollUnsafe(), "Disposal must wait for the active worker step.");
        assert.isUndefined(host.pollUnsafe(), "Disposal must not cancel admitted caller work.");
        assert.strictEqual(
          (yield* Effect.flip(runtime.guard(Effect.succeed("not admitted")))).code,
          "SERVICE_UNAVAILABLE",
        );
        yield* Deferred.succeed(releaseWorker, undefined);
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(closing)));
        assert.isUndefined(host.pollUnsafe(), "Caller work must not hold worker disposal.");
        yield* Deferred.succeed(releaseOperation, undefined);
        const result = yield* Fiber.join(host);
        assert.isTrue(Exit.isSuccess(result));
        if (Exit.isSuccess(result)) assert.strictEqual(result.value, "accepted");
        assert.strictEqual(executions, 1);
      }).pipe(Effect.ensuring(
        Deferred.succeed(releaseWorker, undefined).pipe(
          Effect.andThen(Deferred.succeed(releaseOperation, undefined)),
        ),
      ));
    }),
  );

  it.effect("preserves caller cancellation of an admitted guard", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const stopGate = yield* Deferred.make<void>();
      const runtime = yield* startSynzaRuntime({
        run: Deferred.await(stopGate),
        ready: Effect.void,
        stop: () => { Deferred.doneUnsafe(stopGate, Effect.void); },
      });
      const operation = yield* runtime.guard(
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(released, undefined)),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(operation);
      const result = yield* Fiber.await(operation);
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result)) assert.isTrue(Cause.hasInterrupts(result.cause));
      assert.isTrue(Deferred.isDoneUnsafe(released));
      assert.strictEqual(yield* runtime.guard(Effect.succeed("available")), "available");
    }),
  );

  it.effect("preserves worker failure before readiness after worker cleanup", () =>
    Effect.gen(function* () {
      let released = false;
      const failure = new SynzaError({ code: "SERVICE_UNAVAILABLE", message: "Discovery failed." });
      const error = yield* Effect.flip(startSynzaRuntime({
        run: Effect.fail(failure).pipe(
          Effect.ensuring(Effect.sync(() => { released = true; })),
        ),
        ready: Effect.never,
        stop: () => {},
      }));
      assert.strictEqual(error, failure);
      assert.isTrue(released, "Startup must observe worker cleanup before returning failure.");
    }),
  );

  it.effect("does not open admission when readiness is followed immediately by failure", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const failure = new SynzaError({ code: "INTERNAL_ERROR", message: "Worker failed after discovery." });
      const error = yield* Effect.flip(startSynzaRuntime({
        run: Deferred.succeed(ready, undefined).pipe(Effect.andThen(Effect.fail(failure))),
        ready: Deferred.await(ready),
        stop: () => {},
      }));
      assert.strictEqual(error, failure);
    }),
  );

  it.effect("rejects unexpected successful worker termination", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(startSynzaRuntime({
        run: Effect.void,
        ready: Effect.void,
        stop: () => {},
      }));
      assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
    }),
  );

  it.effect.each(["failure", "defect", "defectWithCode", "unknownCode", "success"] as const)(
    "closes admission and reports sanitized %s diagnostics after readiness",
    (kind) => Effect.gen(function* () {
      const terminate = yield* Deferred.make<void>();
      const logged = yield* Deferred.make<void>();
      const entries: Array<{ message: unknown; reasons: unknown }> = [];
      const logger = Logger.make((entry) => {
        entries.push({ message: entry.message, reasons: entry.cause.reasons });
        Deferred.doneUnsafe(logged, Effect.void);
      });
      const secret = "sk_test_private_provider_payload";
      const failure = new SynzaError({
        code: kind === "unknownCode" ? secret : "OUTCOME_UNKNOWN",
        message: secret,
      });
      const termination = kind === "success" ? Effect.void
        : kind === "defect" ? Effect.die(new Error(secret))
        : kind === "defectWithCode" ? Effect.die(failure)
        : Effect.fail(failure);
      const runtime = yield* startSynzaRuntime({
        run: Deferred.await(terminate).pipe(Effect.andThen(termination)),
        ready: Effect.void,
        stop: () => { Deferred.doneUnsafe(terminate, Effect.void); },
      }).pipe(Effect.provide(Logger.layer([logger])));
      assert.strictEqual(yield* runtime.guard(Effect.succeed("available")), "available");
      yield* Deferred.succeed(terminate, undefined);
      yield* Deferred.await(logged);
      let executed = false;
      const error = yield* Effect.flip(runtime.guard(Effect.sync(() => { executed = true; })));
      assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
      assert.isFalse(executed);
      const response = yield* runtime.guardHandler(() => Effect.sync(() => {
        executed = true;
        return new Response(null, { status: 200 });
      }))(new Request("https://example.com/billing"));
      assert.strictEqual(response.status, 503);
      assert.isFalse(executed);
      const reason = kind === "success" ? { kind: "UnexpectedSuccess" }
        : kind === "defect" ? { kind: "Die" }
        : kind === "defectWithCode" ? { kind: "Die", code: "OUTCOME_UNKNOWN" }
        : kind === "unknownCode" ? { kind: "Fail" }
        : { kind: "Fail", code: "OUTCOME_UNKNOWN" };
      assert.deepStrictEqual(entries, [{
        message: ["Billing processor stopped; admission is closed.", { reasons: [reason] }],
        reasons: [],
      }]);
      assert.notInclude(JSON.stringify(entries), secret);
    }),
  );

  it.effect.each([false, true])(
    "reports sanitized shutdown defects without logging clean completion (defect: %s)",
    (defect) => Effect.gen(function* () {
      const entries: Array<{ message: unknown; reasons: unknown }> = [];
      const logger = Logger.make((entry) => {
        entries.push({ message: entry.message, reasons: entry.cause.reasons });
      });
      const scope = yield* Effect.acquireRelease(
        Scope.make(),
        (owned) => Scope.close(owned, Exit.void),
      );
      const secret = "private_shutdown_payload";
      const stopGate = yield* Deferred.make<void>();
      yield* startSynzaRuntime({
        run: Deferred.await(stopGate).pipe(
          Effect.ensuring(defect ? Effect.die(new Error(secret)) : Effect.void),
        ),
        ready: Effect.void,
        stop: () => { Deferred.doneUnsafe(stopGate, Effect.void); },
      }).pipe(Scope.provide(scope), Effect.provide(Logger.layer([logger])));
      const result = yield* Scope.close(scope, Exit.void).pipe(Effect.exit);
      assert.isTrue(Exit.isSuccess(result), "Disposal observes worker exit without replaying its defect.");
      if (!defect) {
        assert.isEmpty(entries);
        return;
      }
      assert.lengthOf(entries, 1);
      assert.isEmpty(entries[0]!.reasons);
      const message = entries[0]!.message as [string, { reasons: Array<{ kind: string }> }];
      assert.strictEqual(message[0], "Billing processor stopped; admission is closed.");
      assert.deepStrictEqual(message[1].reasons, [{ kind: "Die" }]);
      assert.notInclude(JSON.stringify(entries), secret);
    }),
  );

  it.effect("cleans up a live worker before returning a readiness failure", () =>
    Effect.gen(function* () {
      const released = yield* Deferred.make<void>();
      const stopGate = yield* Deferred.make<void>();
      const failure = new SynzaError({ code: "SERVICE_UNAVAILABLE", message: "Readiness failed." });
      let stopped = false;
      const error = yield* Effect.flip(startSynzaRuntime({
        run: Deferred.await(stopGate).pipe(Effect.ensuring(Deferred.succeed(released, undefined))),
        ready: Effect.fail(failure),
        stop: () => {
          stopped = true;
          Deferred.doneUnsafe(stopGate, Effect.void);
        },
      }));
      assert.strictEqual(error, failure);
      assert.isTrue(Deferred.isDoneUnsafe(released));
      assert.isTrue(stopped);
    }),
  );

  it.effect("cleans up startup interruption without closing the caller scope", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const stopGate = yield* Deferred.make<void>();
      const caller = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void));
      let callerClosed = false;
      yield* Scope.addFinalizer(caller, Effect.sync(() => { callerClosed = true; }));
      let stopped = false;
      const startup = yield* startSynzaRuntime({
        run: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(stopGate)),
          Effect.ensuring(Deferred.succeed(released, undefined)),
        ),
        ready: Effect.never,
        stop: () => {
          stopped = true;
          Deferred.doneUnsafe(stopGate, Effect.void);
        },
      }).pipe(Scope.provide(caller), Effect.forkChild);
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(startup);
      assert.isTrue(Deferred.isDoneUnsafe(released));
      assert.isTrue(stopped);
      assert.isFalse(callerClosed);
      yield* Scope.close(caller, Exit.void);
      assert.isTrue(callerClosed);
    }),
  );

  it.effect("preserves startup failure after waiting for active worker cleanup", () =>
    Effect.gen(function* () {
      const finalizing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const stopGate = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined).pipe(Effect.asVoid));
      const failure = new SynzaError({ code: "SERVICE_UNAVAILABLE", message: "Readiness failed." });
      const startup = yield* startSynzaRuntime({
        run: Deferred.await(stopGate).pipe(Effect.ensuring(
          Deferred.succeed(finalizing, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.ensuring(Deferred.succeed(released, undefined)),
          ),
        )),
        ready: Effect.fail(failure),
        stop: () => { Deferred.doneUnsafe(stopGate, Effect.void); },
      }).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(finalizing);
      yield* Effect.gen(function* () {
        yield* TestClock.adjust("10 seconds");
        assert.isUndefined(startup.pollUnsafe(), "Startup must await active worker cleanup.");
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      const result = yield* Fiber.join(startup);
      assert.isTrue(Exit.isFailure(result));
      if (Exit.isFailure(result)) {
        assert.isTrue(result.cause.reasons.some((reason) =>
          reason._tag === "Fail" && reason.error === failure));
      }
      yield* Deferred.await(released);
    }),
  );

  it.effect("does not reopen admission when shutdown signals readiness before worker termination", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined).pipe(Effect.asVoid));
      const caller = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void));
      const startup = yield* startSynzaRuntime({
        run: Effect.uninterruptible(
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.ensuring(Deferred.succeed(released, undefined)),
          ),
        ),
        ready: Deferred.await(ready),
        stop: () => {
          Deferred.doneUnsafe(stopped, Effect.void);
          Deferred.doneUnsafe(ready, Effect.void);
        },
      }).pipe(Scope.provide(caller), Effect.exit, Effect.forkChild);
      yield* Deferred.await(entered);
      const shutdown = yield* Scope.close(caller, Exit.void).pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(stopped);
      yield* Effect.gen(function* () {
        yield* Effect.yieldNow;
        assert.isUndefined(shutdown.pollUnsafe(), "Scope closure must await the active worker.");
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      const startupResult = yield* Fiber.join(startup);
      assert.isTrue(Exit.isFailure(startupResult));
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(shutdown)));
      yield* Deferred.await(released);
    }),
  );
});
