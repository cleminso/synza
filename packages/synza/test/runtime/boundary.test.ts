import { Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { describe, expect, it } from "vitest";

import { safeCauseReasons, publicError, publicBillingError } from "../../src/errors/public.ts";
import { SynzaError } from "../../src/errors/synzaError.ts";
import { startSynzaRuntime } from "../../src/runtime/admission.ts";
import { executePromise } from "../../src/runtime/promise.ts";

class Instance extends Context.Service<Instance, { readonly name: string }>()("test/Instance") {}
class Caller extends Context.Service<Caller, string>()("test/Caller") {}

describe("instance execution boundary", () => {
  it("binds instance services without replacing caller context, clock, or tracing", async () => {
    const { bindInstanceServices } = await import("../../src/runtime/bind.ts");
    const bound = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Layer.build(Layer.succeed(Instance, { name: "billing" }));
          return bindInstanceServices(context)(
            Effect.gen(function* () {
              return {
                instance: (yield* Instance).name,
                caller: yield* Caller,
                now: yield* Clock.currentTimeMillis,
                span: (yield* Effect.currentSpan).name,
              };
            }),
          );
        }),
      ).pipe(Effect.provideService(Caller, "startup")),
    );
    const result = await Effect.runPromise(
      bound.pipe(
        Effect.provideService(Caller, "request"),
        Effect.provideService(
          Clock.Clock,
          Object.assign(Object.create(Effect.runSync(Clock.Clock)) as Clock.Clock, {
            currentTimeMillisUnsafe: () => 42,
            currentTimeMillis: Effect.succeed(42),
          }),
        ),
        Effect.withSpan("request"),
      ),
    );
    expect(result).toEqual({ instance: "billing", caller: "request", now: 42, span: "request" });
  });

  it("closes admission and drains interrupted caller cleanup before scope release", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const stopped = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const cleaned = yield* Deferred.make<void>();
        let released = false;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            released = true;
          }),
        ).pipe(Scope.provide(scope));
        const runtime = yield* startSynzaRuntime({
          run: Deferred.await(stopped),
          ready: Effect.void,
          stop: () => {
            Deferred.doneUnsafe(stopped, Effect.void);
          },
        }).pipe(Scope.provide(scope));
        const call = yield* Effect.forkChild(
          runtime.guard(
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.await(cleaned)),
            ),
          ),
        );
        yield* Deferred.await(entered);
        const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        yield* Deferred.await(stopped);
        const rejected = yield* runtime.guard(Effect.void).pipe(Effect.exit);
        expect(Exit.isFailure(rejected)).toBe(true);
        expect(released).toBe(false);
        const interrupting = yield* Effect.forkChild(Fiber.interrupt(call));
        yield* Deferred.succeed(cleaned, undefined);
        yield* Fiber.join(interrupting);
        yield* Fiber.join(closing);
        expect(released).toBe(true);
      }),
    );
  });

  it("does not admit after a processor stops successfully before readiness", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          return yield* startSynzaRuntime({
            run: Effect.void,
            ready: Effect.never,
            stop: () => {},
          });
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(
        exit.cause.reasons.some(
          (reason) =>
            reason._tag === "Fail" &&
            reason.error instanceof SynzaError &&
            reason.error.code === "SERVICE_UNAVAILABLE",
        ),
      ).toBe(true);
    }
  });

  it("preserves readiness failure and processor cleanup defect together", async () => {
    const original = new SynzaError({ code: "SERVICE_UNAVAILABLE", message: "Readiness failed." });
    const cleanup = new Error("private cleanup detail");
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const stopped = yield* Deferred.make<void>();
          return yield* startSynzaRuntime({
            run: Deferred.await(stopped),
            ready: Effect.fail(original),
            stop: () => {
              Deferred.doneUnsafe(stopped, Effect.void);
              throw cleanup;
            },
          });
        }),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(
        exit.cause.reasons.some((reason) => reason._tag === "Fail" && reason.error === original),
      ).toBe(true);
      expect(
        exit.cause.reasons.some((reason) => reason._tag === "Die" && reason.defect === cleanup),
      ).toBe(true);
    }
  });

  it("drains admitted work before resource release even when processor stop throws", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const stopped = yield* Deferred.make<void>();
        const entered = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const cleanup = new Error("private stop detail");
        let released = false;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            released = true;
          }),
        ).pipe(Scope.provide(scope));
        const runtime = yield* startSynzaRuntime({
          run: Deferred.await(stopped),
          ready: Effect.void,
          stop: () => {
            Deferred.doneUnsafe(stopped, Effect.void);
            throw cleanup;
          },
        }).pipe(Scope.provide(scope));
        const call = yield* Effect.forkChild(
          runtime.guard(
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(finish))),
          ),
        );
        yield* Deferred.await(entered);
        const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void).pipe(Effect.exit));
        yield* Deferred.await(stopped);
        yield* Effect.yieldNow;
        expect(released).toBe(false);
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(call);
        const exit = yield* Fiber.join(closing);
        expect(released).toBe(true);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(
            exit.cause.reasons.some((reason) => reason._tag === "Die" && reason.defect === cleanup),
          ).toBe(true);
        }
      }),
    );
  });
});

describe("public failure boundary", () => {
  it("does not infer storage failures from arbitrary private tags", () => {
    expect(publicError({ _tag: "PrivateFailure", message: "secret" }).code).toBe("INTERNAL_ERROR");
    expect(publicBillingError({ _tag: "PrivateFailure", message: "secret" }).code).toBe(
      "INTERNAL_ERROR",
    );
  });

  it("projects completion failures without exposing verification reasons", async () => {
    const { CompletionEvidenceInvalid, CompletionConflict } =
      await import("../../src/subscriptions/complete.ts");
    const invalid = publicBillingError(new CompletionEvidenceInvalid({ reason: "secret" }));
    const conflict = publicBillingError(new CompletionConflict({ reason: "secret" }));
    expect(invalid.code).toBe("OUTCOME_UNKNOWN");
    expect(conflict.code).toBe("CONFLICT");
    expect(`${invalid.message} ${conflict.message}`).not.toContain("secret");
  });

  it("classifies every combined reason without retaining private data", () => {
    const original = new SynzaError({ code: "OUTCOME_UNKNOWN", message: "safe" });
    const cause = Cause.combine(Cause.fail(original), Cause.die({ token: "secret" }));
    expect(safeCauseReasons(cause)).toEqual([
      { kind: "Fail", code: "OUTCOME_UNKNOWN" },
      { kind: "Die" },
    ]);
    expect(JSON.stringify(safeCauseReasons(cause))).not.toContain("secret");
  });

  it("preserves typed failure identity when cleanup also fails", async () => {
    const original = new SynzaError({ code: "CONFLICT", message: "safe" });
    await expect(
      executePromise(Effect.failCause(Cause.combine(Cause.fail(original), Cause.die("secret")))),
    ).rejects.toBe(original);
  });
});
