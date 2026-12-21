/* Acquire the billing backend and register cleanup only for Synza-owned Jazz. */
import { Effect, Equal, Predicate, Record } from "effect";
import { createJazz, memory, remote, sqlite } from "jazz-tools/backend";

import { failure } from "#api/error.ts";
import { SynzaError } from "#api/publicError.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import type { HostApp, ResolvedOptions } from "./options.ts";

type Storage = ResolvedOptions["storage"];

// @lat: [[storage#Resource ownership and Effect bridges]]
export const acquireStorage = Effect.fnUntraced(function* ({ storage, provider }: ResolvedOptions) {
  const { app, permissions } = provider;
  if (storage.type === "host") {
    const host = yield* Effect.tryPromise({
      try: async () => storage.load(),
      catch: internalError,
    });
    return yield* Effect.try({
      try: () => {
        const { jazz, app } = host;
        if (typeof jazz.ready !== "function" || !compatible(app, provider.app))
          throw new Error("Incompatible host billing storage");
        return { jazz, app };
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
