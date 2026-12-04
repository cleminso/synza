import { resolve } from "node:path";

import { Effect } from "effect";
import {
  createJazz,
  memory,
  remote,
  sqlite,
  type CreateJazzOptions,
  type Jazz,
  type JazzStore,
} from "jazz-tools/backend";

import { SynzaError } from "#errors/synzaError.ts";
import type { BillingApp, BillingDefinitions, SynzaPlugin } from "#setup/synza.plugin.ts";

import { validateBillingCompatibility } from "./schemaCompatibility.ts";

export type SynzaStoreConfig =
  | Readonly<{ type: "sqlite" } & Parameters<typeof sqlite>[0]>
  | Readonly<{ type: "memory" } & NonNullable<Parameters<typeof memory>[0]>>
  | Readonly<{ type: "remote" } & Parameters<typeof remote>[0]>;

export type SynzaStorageOptions =
  | { readonly storage: Jazz; readonly app: BillingApp }
  | { readonly storage: SynzaStoreConfig; readonly app?: never };

/** Host artifacts stay lazy so generation can run before they exist. */
export type PublicationTarget =
  | SynzaStoreConfig
  | (() => CreateJazzOptions | Promise<CreateJazzOptions>);

// @lat: [[setup#Integration configuration and lifecycle#Storage and platform configuration]]
// Use the caller's startup scope. Compatibility precedes acquisition; readiness
// does not transfer ownership of a supplied instance.
export const acquireSynzaStorage = Effect.fnUntraced(function* (
  options: SynzaStorageOptions,
  definitions: BillingDefinitions,
  payment: Pick<NonNullable<SynzaPlugin["payment"]>, "loadApp">,
) {
  const storageOption = options.storage;
  if (isStoreConfig(storageOption) && options.app !== undefined) {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message: "A managed store uses its package-owned billing app.",
      }),
    );
  }
  const selected = isStoreConfig(storageOption)
    ? yield* Effect.tryPromise({
        try: () => {
          if (!payment.loadApp) {
            throw new SynzaError({
              code: "INVALID_INPUT",
              message: "This payment integration does not supply a managed billing app.",
            });
          }
          return payment.loadApp();
        },
        catch: (cause) =>
          cause instanceof SynzaError
            ? cause
            : new SynzaError({
                code: "SERVICE_UNAVAILABLE",
                message: "The managed billing app could not be loaded.",
              }),
      }).pipe(
        Effect.map(({ app, permissions }) => ({
          app,
          storage: Effect.try({
            try: () => ({ app, permissions, store: nativeStore(storageOption) }),
            catch: storageConfigurationError,
          }).pipe(Effect.flatMap(acquireOwnedJazz)),
        })),
      )
    : { app: options.app, storage: acquireSuppliedJazz(storageOption) };
  const app = selected.app;
  if (!app) {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message: "Supplied Jazz requires its complete generated app.",
      }),
    );
  }
  yield* Effect.try({
    try: () => validateBillingCompatibility(app, definitions),
    catch: (cause) =>
      cause instanceof SynzaError
        ? cause
        : new SynzaError({
            code: "INVALID_INPUT",
            message: "Invalid billing app.",
          }),
  });
  const jazz = yield* selected.storage;
  yield* awaitJazzReady(jazz);
  return { jazz, app };
});

// @lat: [[publishCatalog#Goal and invocation]]
// Publication owns its connection, including when it uses the host's complete app.
export const acquirePublicationStorage = Effect.fnUntraced(function* (
  target: SynzaStoreConfig | CreateJazzOptions,
  definitions: BillingDefinitions,
  payment: Pick<NonNullable<SynzaPlugin["payment"]>, "loadApp">,
) {
  if (isStoreConfig(target)) {
    return yield* acquireSynzaStorage({ storage: target }, definitions, payment);
  }
  yield* Effect.try({
    try: () => validateBillingCompatibility(target.app as BillingApp, definitions),
    catch: storageConfigurationError,
  });
  const jazz = yield* acquireOwnedJazz(target);
  yield* awaitJazzReady(jazz);
  return { jazz, app: target.app as BillingApp };
});

const awaitJazzReady = (jazz: Jazz) =>
  Effect.tryPromise({
    try: () => jazz.ready(),
    catch: () =>
      new SynzaError({
        code: "SERVICE_UNAVAILABLE",
        message: "Jazz could not be initialized.",
      }),
  });

type StorageAcquisitions = {
  readonly instances: WeakSet<Jazz>;
  readonly targets: Set<string>;
};

// Jazz pools stores across module copies. Claims must use the same process boundary.
const registryKey = Symbol.for("synza.storageAcquisitions");
const processRegistry = globalThis as typeof globalThis & {
  [registryKey]?: StorageAcquisitions;
};
const acquisitions = (processRegistry[registryKey] ??= {
  instances: new WeakSet<Jazz>(),
  targets: new Set<string>(),
});

function isStoreConfig(
  storage: Jazz | SynzaStoreConfig | CreateJazzOptions,
): storage is SynzaStoreConfig {
  return typeof storage === "object" && storage !== null && "type" in storage;
}

// @lat: [[storage#Database sharing and connections]]
// Claims cover Synza acquisitions, not unrelated Jazz instances or other processes.
const acquireSuppliedJazz = (jazz: Jazz) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        if (!jazz || typeof jazz.ready !== "function" || typeof jazz.close !== "function") {
          throw invalidStorage();
        }
        if (acquisitions.instances.has(jazz)) throw duplicateStorage();
        acquisitions.instances.add(jazz);
        return jazz;
      },
      catch: storageConfigurationError,
    }),
    (supplied) =>
      Effect.sync(() => {
        acquisitions.instances.delete(supplied);
      }),
  );

// @lat: [[storage#Resource ownership and Effect bridges]]
// Register release before readiness. Later processor finalizers run before native close.
const acquireOwnedJazz = (options: CreateJazzOptions) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const key = targetKey(options.store);
        if (key !== undefined && acquisitions.targets.has(key)) throw duplicateStorage();
        if (key !== undefined) acquisitions.targets.add(key);
        try {
          const jazz = createJazz(options);
          acquisitions.instances.add(jazz);
          return { jazz, key };
        } catch (cause) {
          if (key !== undefined) acquisitions.targets.delete(key);
          throw cause;
        }
      },
      catch: storageConfigurationError,
    }),
    ({ jazz, key }) =>
      Effect.gen(function* () {
        yield* Effect.tryPromise({
          try: () => jazz.close(),
          catch: () =>
            new SynzaError({
              code: "SERVICE_UNAVAILABLE",
              message: "Billing storage could not be closed.",
            }),
        }).pipe(
          Effect.tapError(() => Effect.logError("Billing storage cleanup failed.")),
          Effect.orDie,
        );
        // A failed close keeps the target claimed: native release is not established.
        acquisitions.instances.delete(jazz);
        if (key !== undefined) acquisitions.targets.delete(key);
      }),
  ).pipe(Effect.map(({ jazz }) => jazz));

function nativeStore(config: SynzaStoreConfig): JazzStore {
  switch (config.type) {
    case "memory":
      return memory(config);
    case "sqlite":
      return sqlite(config);
    case "remote":
      return remote(config);
    default:
      throw invalidStorage();
  }
}

function targetKey(store: JazzStore): string | undefined {
  if (!("kind" in store)) return undefined;
  switch (store.kind) {
    case "sqlite":
      if (!("path" in store) || typeof store.path !== "string") throw invalidStorage();
      return `sqlite:${resolve(store.path)}`;
    case "remote":
      if (
        !("url" in store) ||
        typeof store.url !== "string" ||
        !("appId" in store) ||
        typeof store.appId !== "string"
      ) {
        throw invalidStorage();
      }
      return `remote:${new URL(store.url).href}:${store.appId}`;
    default:
      return undefined;
  }
}

function duplicateStorage() {
  return new SynzaError({
    code: "CONFLICT",
    message: "This billing storage is already acquired by Synza.",
  });
}

function invalidStorage() {
  return new SynzaError({
    code: "INVALID_INPUT",
    message: "Invalid billing storage configuration.",
  });
}

function storageConfigurationError(cause: unknown) {
  return cause instanceof SynzaError ? cause : invalidStorage();
}
