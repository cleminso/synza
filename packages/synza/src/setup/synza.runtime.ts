import { Cause, Effect, Exit, Fiber, Scope } from "effect";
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
// Own execution, not storage or billing rules. The child scope releases a worker
// on failed/interrupted startup even when the caller keeps its own scope open.
export const startSynzaRuntime = Effect.fnUntraced(function* (worker: {
  readonly run: Effect.Effect<void, SynzaError>;
  readonly ready: Effect.Effect<void, SynzaError>;
  readonly stop: () => void;
}) {
  const parent = yield* Scope.Scope;
  const lifetime = yield* Scope.fork(parent);
  let available = false;
  let closing = false;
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
          available = false;
          closing = true;
          // An already terminated run owns no live work. In particular, rejection
          // of a duplicate run must not stop the original worker.
          if (terminalExit === undefined) yield* Effect.sync(worker.stop);
          yield* Fiber.interrupt(owned).pipe(
            Effect.timeoutOrElse({
              duration: "5 seconds",
              orElse: () =>
                Effect.die(
                  new SynzaError({
                    code: "SERVICE_UNAVAILABLE",
                    message: "Billing processor cleanup did not finish.",
                  }),
                ),
            }),
          );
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
    if (closing) return yield* Effect.fail(unavailable());
    available = true;
    return {
      guard: <A, E, R>(operation: Effect.Effect<A, E, R>) =>
        Effect.suspend<A, E | SynzaError, R>(() =>
          available ? operation : Effect.fail(unavailable()),
        ),
      guardHandler:
        <E, R>(handler: BillingHttpHandler<E, R>): BillingHttpHandler<E, R> =>
        (request) =>
          Effect.suspend(() =>
            available ? handler(request) : Effect.succeed(new Response(null, { status: 503 })),
          ),
    };
  });
  return yield* startup.pipe(
    Scope.provide(lifetime),
    Effect.onExit((exit) => (Exit.isFailure(exit) ? Scope.close(lifetime, exit) : Effect.void)),
  );
});

export type SynzaRuntime = Effect.Success<ReturnType<typeof startSynzaRuntime>>;
