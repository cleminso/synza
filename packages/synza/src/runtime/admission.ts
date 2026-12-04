import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect";

import { safeCauseReasons } from "#errors/public.ts";
import { SynzaError } from "#errors/synzaError.ts";
import type { BillingHttpHandler } from "#transport/handler.ts";

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
// Keep operations on caller fibers, but drain their execution before releasing storage.
// The child scope also releases the processor on failed/interrupted startup.
export const startSynzaRuntime = Effect.fnUntraced(function* (worker: {
  readonly run: Effect.Effect<void, SynzaError>;
  readonly ready: Effect.Effect<void, SynzaError>;
  readonly stop: () => void;
  readonly isAvailable?: (() => boolean) | undefined;
}) {
  const parent = yield* Scope.Scope;
  const lifetime = yield* Scope.fork(parent);
  let available = false;
  let closing = false;
  let activeCalls = 0;
  const drained = yield* Deferred.make<void>();
  const acquireAdmission = Effect.sync(() => {
    if (!available || closing || !(worker.isAvailable?.() ?? true)) return false;
    activeCalls++;
    return true;
  });
  const releaseAdmission = (admitted: boolean) =>
    Effect.sync(() => {
      if (!admitted) return;
      activeCalls--;
      if (closing && activeCalls === 0) Deferred.doneUnsafe(drained, Effect.void);
    });
  let terminalExit: Exit.Exit<void, SynzaError> | undefined;
  const unavailable = () =>
    new SynzaError({
      code: "SERVICE_UNAVAILABLE",
      message: "Billing processing is unavailable.",
    });
  const run = worker.run.pipe(
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        terminalExit = exit;
        available = false;
        const cause = Exit.isFailure(exit) ? exit.cause : undefined;
        if (closing && (!cause || (!Cause.hasFails(cause) && !Cause.hasDies(cause)))) return;
        // @lat: [[stripeExecution#Processing and recovery decisions]]
        // Classify failure without logging provider payloads, messages, stacks, or arbitrary codes.
        const reasons = cause ? safeCauseReasons(cause) : [{ kind: "UnexpectedSuccess" }];
        yield* Effect.logError("Billing processor stopped; admission is closed.", { reasons });
      }),
    ),
  );
  const startup = Effect.gen(function* () {
    const fiber = yield* Effect.acquireRelease(
      Effect.forkDetach(run, { startImmediately: true }),
      (owned) =>
        Effect.gen(function* () {
          closing = true;
          available = false;
          // A rejected duplicate run must not stop the original worker.
          const stopped = yield* (
            terminalExit === undefined ? Effect.sync(worker.stop) : Effect.void
          ).pipe(Effect.exit);
          if (activeCalls === 0) yield* Deferred.succeed(drained, undefined);
          // Let active work finish. Worker failures are logged by run, not replayed here.
          yield* Fiber.await(owned);
          yield* Deferred.await(drained);
          // A broken stop hook does not authorize releasing storage beneath
          // admitted work. Report its defect only after the same drainage.
          yield* stopped;
        }),
    );
    // Race the join waiter, not execution. Readiness must not cancel the worker,
    // and unexpected successful termination cannot establish readiness.
    yield* Effect.raceFirst(
      worker.ready,
      Fiber.join(fiber).pipe(Effect.andThen(Effect.fail(unavailable()))),
    );
    // No yield between the terminal check and opening admission.
    if (terminalExit !== undefined) {
      yield* terminalExit;
      return yield* Effect.fail(unavailable());
    }
    if (closing || !(worker.isAvailable?.() ?? true)) return yield* Effect.fail(unavailable());
    available = true;
    return {
      guard: <A, E, R>(operation: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          acquireAdmission,
          (admitted): Effect.Effect<A, E | SynzaError, R> =>
            admitted ? operation : Effect.fail(unavailable()),
          releaseAdmission,
        ),
      guardHandler:
        <E, R>(handler: BillingHttpHandler<E, R>): BillingHttpHandler<E, R> =>
        (request) =>
          Effect.acquireUseRelease(
            acquireAdmission,
            (admitted) =>
              admitted ? handler(request) : Effect.succeed(new Response(null, { status: 503 })),
            releaseAdmission,
          ),
    };
  });
  return yield* withStartupCleanup(startup.pipe(Scope.provide(lifetime)), lifetime);
});

export type SynzaRuntime = Effect.Success<ReturnType<typeof startSynzaRuntime>>;

// @lat: [[storage#Resource ownership and Effect bridges]]
// A failing finalizer can elect defects over typed failures. Combine outside
// the finalizer so cleanup stays observable without replacing startup's Cause.
export function withStartupCleanup<A, E, R>(
  startup: Effect.Effect<A, E, R>,
  lifetime: Scope.Closeable,
) {
  return Effect.uninterruptibleMask((restore) =>
    restore(startup).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const cleanup = yield* Scope.close(lifetime, Exit.failCause(cause)).pipe(Effect.exit);
          return yield* Effect.failCause(
            Exit.isFailure(cleanup) ? Cause.combine(cause, cleanup.cause) : cause,
          );
        }),
      ),
    ),
  );
}
