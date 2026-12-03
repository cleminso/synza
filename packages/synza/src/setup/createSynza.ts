import { Cause, Effect, Exit, Scope } from "effect";
import { Jazz } from "jazz-tools/effect";

import {
  CatalogValidationError,
  validateCatalog,
  type PlanDeclaration,
} from "#catalog/catalog.model.ts";
import { executePromise } from "#error/executePromise.ts";
import { SynzaError } from "#error/synzaError.ts";
import { validateBillingHttpOptions, type BillingHttpOptions } from "#http/billing.handler.ts";
import type { SubscriptionCallbacks } from "#subscription/callbacks.service.ts";

import { bindSynzaOperations, type SynzaContext } from "./synza.binding.ts";
import { resolveSynzaDefinition, type PreparedPayment, type SynzaPlugin } from "./synza.plugin.ts";
import { startSynzaRuntime } from "./synza.runtime.ts";
import { acquireSynzaStorage, type SynzaStorageOptions } from "./synza.storage.ts";

export type SynzaConfig<Plans extends readonly PlanDeclaration[] = readonly PlanDeclaration[]> =
  BillingHttpOptions & {
    readonly plans: Plans;
    readonly plugins: readonly SynzaPlugin[];
    readonly on?: SubscriptionCallbacks | undefined;
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins?: readonly string[] | undefined;
  };

export type SynzaOptions<Plans extends readonly PlanDeclaration[] = readonly PlanDeclaration[]> =
  SynzaConfig<Plans> & SynzaStorageOptions;

export type SynzaPromiseOptions<
  Plans extends readonly PlanDeclaration[] = readonly PlanDeclaration[],
> = SynzaOptions<Plans> & {
  readonly onShutdown?: ((shutdown: () => Promise<void>) => void | (() => void)) | undefined;
};

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
export function createSynza<const Plans extends readonly PlanDeclaration[]>(
  options: SynzaOptions<Plans>,
) {
  return acquireSynza(options).pipe(Effect.map((instance) => instance.effects));
}

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
// The host chooses when to stop. Synza owns startup cancellation and cooperative release.
export function createSynzaPromise<const Plans extends readonly PlanDeclaration[]>(
  options: SynzaPromiseOptions<Plans>,
) {
  const lifetime = Scope.makeUnsafe();
  const controller = new AbortController();
  let shutdownRequested = false;
  let releasePromise: Promise<Exit.Exit<void>> | undefined;
  let shutdownPromise: Promise<void> | undefined;
  // Scope.close marks the scope closed before finalizers finish. Share completion,
  // not just the closed state, across creation failure and concurrent host callbacks.
  const release = () =>
    (releasePromise ??= Promise.resolve().then(async () => {
      const exit = await starting;
      return Effect.runPromiseExit(Scope.close(lifetime, exit));
    }));
  const shutdown = () => {
    shutdownRequested = true;
    controller.abort();
    return (shutdownPromise ??= Promise.resolve().then(async () => {
      const exit = await starting;
      const cleanup = await release();
      // Failed startup may already have released its child scope. Keep its cleanup
      // defects observable, but shutdown-induced interruption is not a close failure.
      const result =
        Exit.isFailure(exit) && Cause.hasDies(exit.cause)
          ? Effect.failCause(
              Exit.isFailure(cleanup) ? Cause.combine(exit.cause, cleanup.cause) : exit.cause,
            )
          : cleanup;
      await executePromise(result, "Billing shutdown failed.");
    }));
  };
  const starting = Effect.runPromiseExit(
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.try({
          try: () => options.onShutdown?.(shutdown),
          catch: () =>
            new SynzaError({
              code: "SERVICE_UNAVAILABLE",
              message: "Host shutdown registration failed.",
            }),
        }),
        (unregister) =>
          typeof unregister === "function"
            ? Effect.try({
                try: unregister,
                catch: () =>
                  new SynzaError({
                    code: "INTERNAL_ERROR",
                    message: "Host shutdown registration could not be removed.",
                  }),
              }).pipe(
                Effect.tapError(() =>
                  Effect.logError("Host shutdown registration cleanup failed."),
                ),
                Effect.orDie,
              )
            : Effect.void,
      );
      return yield* acquireSynza(options);
    }).pipe(Scope.provide(lifetime)),
    { signal: controller.signal },
  );
  return executePromise(
    Effect.gen(function* () {
      const exit = yield* Effect.promise(() => starting);
      if (Exit.isFailure(exit) || shutdownRequested) {
        const cleanup = yield* Effect.promise(release);
        const cause =
          Exit.isFailure(exit) &&
          (!shutdownRequested || Cause.hasFails(exit.cause) || Cause.hasDies(exit.cause))
            ? exit.cause
            : Cause.fail(
                new SynzaError({
                  code: "SERVICE_UNAVAILABLE",
                  message: "Billing startup was stopped by the host.",
                }),
              );
        return yield* Effect.failCause(
          Exit.isFailure(cleanup) ? Cause.combine(cause, cleanup.cause) : cause,
        );
      }
      return {
        ...exit.value.promise,
        /** Stop admission, drain active work, and release Synza-managed resources. */
        close: shutdown,
      };
    }),
  );
}

const acquireSynza = Effect.fnUntraced(function* <Plans extends readonly PlanDeclaration[]>(
  options: SynzaOptions<Plans>,
) {
  yield* Effect.try({
    try: () => {
      if (!Array.isArray(options.plans)) {
        throw new CatalogValidationError("Plans must be an array.");
      }
      validateCatalog(options.plans);
      validateBillingHttpOptions(options);
    },
    catch: (cause) =>
      new SynzaError({
        code: "INVALID_INPUT",
        message:
          cause instanceof CatalogValidationError ? cause.message : "Invalid billing catalog.",
      }),
  });
  const definition = yield* resolveSynzaDefinition(options);
  const parent = yield* Scope.Scope;
  const lifetime = yield* Scope.fork(parent);
  const startup = Effect.gen(function* () {
    const { jazz, app } = yield* acquireSynzaStorage(
      options,
      definition.tables,
      definition.payment,
    );
    // A closed host scope must not start provider work after asynchronous readiness.
    if (lifetime.state._tag === "Closed") {
      return yield* Effect.fail(
        new SynzaError({
          code: "SERVICE_UNAVAILABLE",
          message: "Billing startup scope is closed.",
        }),
      );
    }
    const db = Jazz.fromDb(jazz.db);
    return yield* startSynzaOperations<Plans>({
      context: { db, tables: app },
      prepare: definition.payment.prepare({ db, app, on: options.on }),
      on: options.on,
      returnUrlBase: options.returnUrlBase,
      approvedReturnOrigins: options.approvedReturnOrigins ?? [],
      basePath: options.basePath,
      identify: options.identify,
      approvedRequestOrigins: options.approvedRequestOrigins,
    });
  });
  return yield* withStartupCleanup(startup.pipe(Scope.provide(lifetime)), lifetime);
});

// @lat: [[storage#Resource ownership and Effect bridges]]
// A failing onError finalizer elects defects over typed failures. Combine outside
// the finalizer so cleanup remains visible without replacing the startup cause.
function withStartupCleanup<A, R>(
  startup: Effect.Effect<A, SynzaError, R>,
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

// One assembly path for public creation and internal initialized-context callers.
export const startSynzaOperations = Effect.fnUntraced(function* <
  Plans extends readonly PlanDeclaration[] = readonly PlanDeclaration[],
>(
  options: BillingHttpOptions & {
    readonly context: SynzaContext;
    readonly prepare: Effect.Effect<PreparedPayment, SynzaError, Scope.Scope>;
    readonly on?: SubscriptionCallbacks | undefined;
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins: readonly string[];
  },
) {
  const lifetime = yield* Scope.Scope;
  const isClosed = () => lifetime.state._tag === "Closed";
  const closed = new SynzaError({
    code: "SERVICE_UNAVAILABLE",
    message: "Billing startup scope is closed.",
  });
  if (isClosed()) return yield* Effect.fail(closed);
  const prepared = yield* options.prepare;
  // A host scope can close while readiness or provider verification is pending.
  if (isClosed()) return yield* Effect.fail(closed);
  const runtime = yield* startSynzaRuntime(prepared.processor);
  return bindSynzaOperations<Plans>({
    ...options,
    integration: prepared.integration,
    handler: prepared.handler,
    runtime,
  });
});
