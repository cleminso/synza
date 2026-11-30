import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { SynzaError } from "../error/synzaError.ts";
import type { BillingHttpHandler } from "../http/billing.handler.ts";

const diagnosticCodes = new Set([
  "SERVICE_UNAVAILABLE",
  "OUTCOME_UNKNOWN",
  "CONFLICT",
  "INVALID_INPUT",
  "INTERNAL_ERROR",
]);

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
        const reasons = cause
          ? cause.reasons.map((reason) => {
              const error =
                reason._tag === "Fail"
                  ? reason.error
                  : reason._tag === "Die"
                    ? reason.defect
                    : undefined;
              return error instanceof SynzaError && diagnosticCodes.has(error.code)
                ? { kind: reason._tag, code: error.code }
                : { kind: reason._tag };
            })
          : [{ kind: "UnexpectedSuccess" }];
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
          if (terminalExit === undefined) yield* Effect.sync(worker.stop);
          if (activeCalls === 0) yield* Deferred.succeed(drained, undefined);
          // Let active work finish. Worker failures are logged by run, not replayed here.
          yield* Fiber.await(owned);
          yield* Deferred.await(drained);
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
  return yield* startup.pipe(
    Scope.provide(lifetime),
    Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(lifetime, exit) : Effect.void)),
  );
});

export type SynzaRuntime = Effect.Success<ReturnType<typeof startSynzaRuntime>>;
