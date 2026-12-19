/* Share storage startup across callers and drain admitted work before releasing Jazz. */
import { Effect, Exit, Fiber, Latch, Scope } from "effect";
import { Jazz } from "jazz-tools/effect";

import { failure } from "#api/error.ts";
import { SynzaError } from "#api/publicError.ts";
import { prepareCatalog } from "#catalog/versions.ts";

import { createBillingContext } from "./context.ts";
import type { BillingContext } from "./context.ts";
import type { ResolvedOptions, SynzaOptions } from "./options.ts";
import { acquireStorage } from "./storage.ts";

// @lat: [[runtime#Runtime lifetime]]
export function createRuntime<O extends SynzaOptions>(options: ResolvedOptions<O>) {
  const catalog = prepareCatalog(options.plans, options.currency);
  const scope = Scope.makeUnsafe();
  const drained = Latch.makeUnsafe();
  let active = 0;
  let storage: Effect.Success<ReturnType<typeof acquireStorage>> | undefined;
  let startup: Fiber.Fiber<BillingContext<O> | SynzaError, SynzaError> | undefined;
  let shutdown: Fiber.Fiber<void, SynzaError> | undefined;
  let releaseFailure: SynzaError | undefined;

  const start = Effect.gen(function* () {
    storage ??= yield* Scope.provide(acquireStorage(options), scope);
    const { jazz, app } = storage;
    // Only a failed store open permits another attempt on this same backend.
    const opened = yield* Effect.result(
      Effect.tryPromise({
        try: () => jazz.ready(),
        catch: (cause) => failure("SERVICE_UNAVAILABLE", cause),
      }),
    );
    if (opened._tag === "Failure") return opened.failure;
    return yield* Effect.try({
      try: () => createBillingContext(options, catalog, Jazz.fromDb(jazz.db), app, jazz.appId),
      catch: (cause) => failure("INTERNAL_ERROR", cause),
    });
  }).pipe(
    // Preserve the startup failure. Cleanup logs failures and close reports them.
    Effect.onError((cause) => Effect.ignore(release(Exit.failCause(cause)))),
  );

  const readyContext = Effect.suspend(() => {
    if (shutdown) return Effect.fail(unavailable());
    const previous = startup?.pollUnsafe();
    if (
      !startup ||
      (previous && Exit.isSuccess(previous) && previous.value instanceof SynzaError)
    ) {
      // Publish the fiber before calling host code, even when load is synchronous.
      startup = Effect.runFork(Effect.andThen(Effect.yieldNow, start));
    }
    return Effect.flatMap(Fiber.await(startup), (exit) => {
      if (shutdown || Exit.hasInterrupts(exit)) return Effect.fail(unavailable());
      if (Exit.isFailure(exit)) return Effect.failCause(exit.cause);
      return exit.value instanceof SynzaError
        ? Effect.fail(exit.value)
        : Effect.succeed(exit.value);
    });
  });

  function run<A, E>(body: (ctx: BillingContext<O>) => Effect.Effect<A, E>) {
    return Effect.flatMap(readyContext, (ctx) =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (shutdown) return Effect.fail(unavailable());
          active++;
          return Effect.succeed(ctx);
        }),
        body,
        () =>
          Effect.sync(() => {
            if (--active === 0 && shutdown) drained.openUnsafe();
          }),
      ),
    );
  }

  // @lat: [[runtime#Runtime lifetime#Synza lifecycle]]
  const stop = Effect.gen(function* () {
    if (startup) yield* Fiber.interrupt(startup);
    if (active) yield* drained.await;
    yield* release(Exit.void);
  });
  const close = Effect.suspend(() => {
    shutdown ??= Effect.runFork(Effect.andThen(Effect.yieldNow, stop));
    return Fiber.join(shutdown);
  });

  function release(exit: Exit.Exit<unknown, unknown>) {
    if (releaseFailure) return Effect.fail(releaseFailure);
    return Effect.catchCause(Scope.close(scope, exit), (cause) => {
      releaseFailure = failure("INTERNAL_ERROR", cause);
      return Effect.fail(releaseFailure);
    });
  }

  return { run, ready: Effect.asVoid(readyContext), close };
}

function unavailable() {
  return new SynzaError("SERVICE_UNAVAILABLE");
}
