/* Acquire the billing backend and register cleanup only for Synza-owned Jazz. */
import { Effect, Equal, Predicate, Record } from "effect";
import { createJazz, memory, remote, sqlite } from "jazz-tools/backend";

import { SynzaError } from "#api/error.ts";
import { failure } from "#api/failure.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import type { HostApp, ResolvedOptions } from "./options.ts";

type Storage = ResolvedOptions["storage"];

// @lat: [[storage#Resource ownership and Effect bridges]]
export const acquireStorage = Effect.fnUntraced(function* ({ storage, provider }: ResolvedOptions) {
  const { app, permissions } = provider;
  // @lat: [[runtime#Storage support and compatibility]]
  yield* Effect.tryPromise({
    try: async () => {
      const core = await import("#jazz/bindings/jazz.generated.ts");
      if (!compatible(app, core.app)) throw new Error("Incompatible provider billing storage");
    },
    catch: internalError,
  });
  if (storage.type === "host") {
    return yield* Effect.tryPromise({
      try: async () => {
        const { jazz, app: host } = await storage.load();
        if (typeof jazz.ready !== "function") throw new Error("Invalid host Jazz backend");
        if (host === app) return { jazz, app };
        if (!compatible(host, app)) throw new Error("Incompatible host billing storage");
        return { jazz, app: host };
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
      Effect.tryPromise({
        try: async () => {
          await jazz.close();
          if (key) owners.delete(key);
        },
        catch: internalError,
      }).pipe(
        Effect.tapError(() => Effect.logError("Synza could not close Jazz")),
        Effect.orDie,
      ),
  );
  return { jazz, app };
});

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
