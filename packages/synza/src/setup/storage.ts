/* Acquire the billing backend and client. Release only resources owned by Synza. */
import { Effect, Equal, Predicate, Record, Result } from "effect";
import { createJazz, memory, remote, sqlite } from "jazz-tools/backend";
import type { Jazz as Backend } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import { SynzaError } from "#api/error.ts";
import { failure } from "#api/failure.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import type { HostApp, ResolvedOptions } from "./options.ts";

type Storage = ResolvedOptions["storage"];

// @lat: [[storage#Resource ownership and Effect bridges]]
export const acquireBackend = Effect.fnUntraced(function* ({ storage, provider }: ResolvedOptions) {
  const { app, permissions } = provider;
  yield* checkProviderSchema(provider);
  if (storage.type === "host") {
    return yield* Effect.tryPromise({
      try: async () => {
        const { jazz, app: host } = await storage.load();
        if (typeof jazz.ready !== "function" || typeof jazz.createClient !== "function")
          throw new Error("Invalid host Jazz backend");
        if (host === app) return { open: openStorage(jazz, app, storage.type) };
        if (!compatible(host, app)) throw new Error("Incompatible host billing storage");
        return { open: openStorage(jazz, host, storage.type) };
      },
      catch: internalError,
    });
  }
  // @lat: [[storage#Database sharing and connections]]
  const { jazz } = yield* Effect.acquireRelease(
    Effect.try({
      try: () => {
        const target = store(storage);
        const key = target.kind === "sqlite" ? target.key : undefined;
        if (key && owners.has(key)) throw new SynzaError("CONFLICT");
        const jazz = createJazz({ app, permissions, store: target });
        if (key) owners.add(key);
        return { jazz, key };
      },
      catch: (error) => (error instanceof SynzaError ? error : internalError(error)),
    }),
    ({ jazz, key }) =>
      release(async () => {
        await jazz.close();
        if (key) owners.delete(key);
      }),
  );
  return { open: openStorage(jazz, app, storage.type) };
});

// @lat: [[runtime#Runtime lifetime]]
const openStorage = Effect.fnUntraced(function* (
  jazz: Backend,
  tables: typeof app,
  type: Storage["type"],
) {
  // Only readiness failures allow a retry.
  const ready = yield* Effect.result(
    Effect.tryPromise({
      try: () => jazz.ready(),
      catch: (cause) => failure("SERVICE_UNAVAILABLE", cause),
    }),
  );
  if (Result.isFailure(ready)) return Result.fail(ready.failure);

  const open = Effect.tryPromise({ try: () => jazz.createClient(), catch: internalError });
  // Managed backends track pending clients. On a host backend, defer
  // interruption until the scope owns client cleanup.
  const client = yield* type === "host"
    ? Effect.acquireRelease(open, (client) => release(() => client.close()))
    : open;
  return yield* Effect.try({
    try: () => Result.succeed({ db: Jazz.fromDb(client.db), app: tables, appId: jazz.appId }),
    catch: internalError,
  });
});

function release(close: () => Promise<void>) {
  return Effect.tryPromise({ try: close, catch: internalError }).pipe(
    Effect.tapError(() => Effect.logError("Synza could not close Jazz")),
    Effect.orDie,
  );
}

// Jazz shares SQLite instances across module copies and hot reloads.
const ownerKey = Symbol.for("synza.sqlite.owners");
const shared: typeof globalThis & { [ownerKey]?: Set<string> } = globalThis;
const owners = (shared[ownerKey] ??= new Set<string>());

// @lat: [[storage#Store options]]
function store(storage: Exclude<Storage, { type: "host" }>) {
  switch (storage.type) {
    case "memory":
      return memory();
    case "sqlite":
      return sqlite({ path: storage.path, blobs: "sqlite" });
    case "remote":
      return remote(storage);
  }
}

// @lat: [[runtime#Storage support and compatibility]]
export function checkProviderSchema(provider: ResolvedOptions["provider"]) {
  return Effect.tryPromise({
    try: async () => {
      const core = await import("#jazz/bindings/jazz.generated.ts");
      if (!compatible(provider.app, core.app))
        throw new Error("Incompatible provider billing storage");
    },
    catch: internalError,
  });
}

function compatible(host: HostApp, requiredApp: typeof app): host is typeof app {
  const handles: Readonly<Record<string, unknown>> = host;
  for (const name of Record.keys(requiredApp.wasmSchema)) {
    const required = requiredApp.wasmSchema[name];
    const table = host.wasmSchema[name];
    const handle = handles[name];
    if (
      !table ||
      !Predicate.hasProperty(handle, "_table") ||
      handle._table !== name ||
      !Predicate.hasProperty(handle, "where") ||
      typeof handle.where !== "function"
    )
      return false;
    for (const [key, relation] of Object.entries(required.relations ?? {})) {
      if (!Equal.equals(relation, table.relations?.[key])) return false;
    }
    const columns = new Map(table.columns.map((column) => [column.name, column]));
    for (const column of required.columns) {
      if (!Equal.equals(column, columns.get(column.name))) return false;
      columns.delete(column.name);
    }
    for (const extra of columns.values()) {
      if (!extra.nullable && extra.default === undefined) return false;
    }
  }
  return true;
}

function internalError(cause: unknown) {
  return failure("INTERNAL_ERROR", cause);
}
