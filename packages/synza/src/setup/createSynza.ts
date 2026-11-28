import { Effect, Exit, Scope } from "effect";
import { Jazz } from "jazz-tools/effect";
import type { Jazz as SuppliedJazz } from "jazz-tools/backend";
import { SynzaError } from "../error/synzaError.ts";
import { executePromise } from "../error/executePromise.ts";
import { validateBillingHttpOptions, type BillingHttpOptions } from "../http/billing.handler.ts";
import type { SubscriptionCallbacks } from "../subscription/callbacks.service.ts";
import { startSynzaRuntime } from "./synza.runtime.ts";
import {
  CatalogValidationError,
  validateCatalog,
  type PlanDeclaration,
} from "../catalog/catalog.model.ts";
import { validateBillingCompatibility } from "./billingCompatibility.ts";
import { bindSynzaOperations, type SynzaContext } from "./synza.binding.ts";
import {
  resolveSynzaDefinition,
  type BillingApp,
  type PreparedPayment,
  type SynzaPlugin,
} from "./synza.plugin.ts";

export type SynzaConfig = BillingHttpOptions & {
  readonly plans: readonly PlanDeclaration[];
  readonly plugins: readonly SynzaPlugin[];
  readonly on?: SubscriptionCallbacks | undefined;
  readonly returnUrlBase?: string | undefined;
  readonly approvedReturnOrigins?: readonly string[] | undefined;
};

export type SynzaOptions = SynzaConfig & {
  readonly storage: SuppliedJazz;
  readonly app: BillingApp;
};

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
export function createSynza(options: SynzaOptions) {
  return acquireSynza(options).pipe(Effect.map((instance) => instance.effects));
}

// The Promise instance owns a process-lifetime scope, not the caller's individual calls.
export function createSynzaPromise(options: SynzaOptions) {
  return executePromise(
    Effect.gen(function* () {
      const lifetime = yield* Scope.make();
      const instance = yield* acquireSynza(options).pipe(
        Scope.provide(lifetime),
        Effect.onError((cause) => Scope.close(lifetime, Exit.failCause(cause))),
      );
      return instance.promise;
    }),
  );
}

const acquireSynza = Effect.fnUntraced(function* (options: SynzaOptions) {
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
  yield* Effect.try({
    try: () => validateBillingCompatibility(options.app, definition.tables),
    catch: (cause) =>
      cause instanceof SynzaError
        ? cause
        : new SynzaError({
            code: "INVALID_INPUT",
            message: "Invalid billing app.",
          }),
  });
  yield* Effect.tryPromise({
    try: () => options.storage.ready(),
    catch: () =>
      new SynzaError({
        code: "SERVICE_UNAVAILABLE",
        message: "Jazz could not be initialized.",
      }),
  });
  const parent = yield* Scope.Scope;
  const lifetime = yield* Scope.fork(parent);
  const startup = Effect.gen(function* () {
    const db = Jazz.fromDb(options.storage.db);
    // Use the complete host app; never compile a billing-only replacement.
    return yield* startSynzaOperations({
      context: { db, tables: options.app },
      prepare: definition.payment.prepare({ db, app: options.app, on: options.on }),
      on: options.on,
      returnUrlBase: options.returnUrlBase,
      approvedReturnOrigins: options.approvedReturnOrigins ?? [],
      basePath: options.basePath,
      identify: options.identify,
      approvedRequestOrigins: options.approvedRequestOrigins,
    });
  });
  return yield* startup.pipe(
    Scope.provide(lifetime),
    Effect.onError((cause) => Scope.close(lifetime, Exit.failCause(cause))),
  );
});

// One assembly path for public creation and internal initialized-context callers.
export const startSynzaOperations = Effect.fnUntraced(function* (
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
  return bindSynzaOperations({
    ...options,
    integration: prepared.integration,
    handler: prepared.handler,
    runtime,
  });
});
