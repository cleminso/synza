/* Plan project-local writes and the missing runtime dependencies without loading host code. */
import { Effect, FileSystem, Option, Path, Schema } from "effect";

import { discover } from "#configuration.ts";
import { problem } from "#interaction.ts";

import { route } from "./routes.ts";
import { catalog, client, credentials, server } from "./templates.ts";
import type { Storage } from "./templates.ts";

declare const SYNZA_REQUIREMENTS: Record<string, string>;

const dependencies = Schema.optional(Schema.Record(Schema.String, Schema.String));
const manifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      dependencies,
      devDependencies: dependencies,
      optionalDependencies: dependencies,
      peerDependencies: dependencies,
      packageManager: Schema.optional(Schema.String),
    }),
  ),
);

export const project = Effect.fnUntraced(function* (
  cwd: string,
  storage: Storage,
  replace: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { join, relative, dirname } = yield* Path.Path;
  const pkg = yield* manifest(yield* fs.readFileString(join(cwd, "package.json")));
  const installed = new Set(
    Object.keys({
      ...pkg.devDependencies,
      ...pkg.dependencies,
      ...pkg.peerDependencies,
      ...pkg.optionalDependencies,
    }),
  );
  const config = yield* discover(cwd, "Keep one configuration or select a project with --cwd.");
  const directory = config
    ? relative(cwd, dirname(config))
    : (yield* fs.exists(join(cwd, "src")))
      ? "src"
      : "";
  const path = join(directory, "billing.ts");
  // Do not import an existing project to guess its export names, route root or storage.
  const existing = config && relative(cwd, config);
  const content = server(storage);
  const manual =
    existing && (existing !== path || (replace !== path && (yield* inspect(cwd, path)) !== content))
      ? existing
      : undefined;
  const endpoint = manual ? undefined : yield* route(cwd, installed, path);
  const files = [
    ...(manual ? [] : [{ path, content }]),
    { path: join(directory, "billingClient.ts"), content: client(!!manual) },
    { path: join(directory, "catalog.ts"), content: catalog },
    { path: ".env.example", content: credentials(storage) },
    ...(endpoint ? [endpoint] : []),
  ];
  if (replace && !files.some((file) => file.path === replace))
    return yield* problem("Select a scaffold file for --replace.");
  const writes = [];
  const preserved = [];
  for (const file of files) {
    const previous = yield* inspect(cwd, file.path);
    if (previous === file.content) continue;
    if (previous !== undefined && file.path !== replace) preserved.push(file.path);
    else writes.push({ ...file, previous });
  }
  const manager = yield* packageManager(cwd, pkg.packageManager);
  // Only source runs load the build metadata. Packed commands do not need pnpm.
  const requirements =
    typeof SYNZA_REQUIREMENTS === "undefined"
      ? (yield* Effect.tryPromise(() => import("../../dependencies.ts"))).requirements
      : SYNZA_REQUIREMENTS;
  const missing = Object.entries(requirements)
    .filter(([name]) => !installed.has(name))
    .map(([, spec]) => spec);
  return { writes, preserved, manager, missing, endpoint, manual };
});

const packageManager = Effect.fnUntraced(function* (cwd: string, declared?: string) {
  const fs = yield* FileSystem.FileSystem;
  const { join } = yield* Path.Path;
  const locks = {
    pnpm: "pnpm-lock.yaml",
    yarn: "yarn.lock",
    bun: "bun.lock",
    npm: "package-lock.json",
  };
  for (const [name, lock] of Object.entries(locks)) {
    if (declared ? declared.split("@")[0] === name : yield* fs.exists(join(cwd, lock))) return name;
  }
  if (declared) return yield* problem("Unsupported package manager.");
  return (yield* fs.exists(join(cwd, "bun.lockb"))) ? "bun" : "npm";
});

// @lat: [[cli#Configuration and files]]
const inspect = Effect.fnUntraced(function* (cwd: string, path: string) {
  const fs = yield* FileSystem.FileSystem;
  const { join, sep } = yield* Path.Path;
  let current = cwd;
  for (const part of path.split(sep)) {
    if (part === "..") return yield* problem("Invalid scaffold path.");
    current = join(current, part);
    const stat = yield* fs.lstat(current).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (!stat) return undefined;
    if (current === join(cwd, path)) {
      if (stat.type !== "File" || !Option.contains(stat.nlink, 1n))
        return yield* problem("Expected a regular scaffold file.");
      return yield* fs.readFileString(current);
    }
    if (stat.type !== "Directory") return yield* problem("Expected a project directory.");
  }
});

export const write = Effect.fnUntraced(function* (
  cwd: string,
  files: Effect.Success<ReturnType<typeof project>>["writes"],
) {
  const fs = yield* FileSystem.FileSystem;
  const { join, dirname } = yield* Path.Path;
  for (const { path, content, previous } of files) {
    if ((yield* inspect(cwd, path)) !== previous) return yield* problem("Scaffold target changed.");
    const target = join(cwd, path);
    yield* fs.makeDirectory(dirname(target), { recursive: true });
    yield* fs.writeFileString(target, content, { flag: previous === undefined ? "wx" : "w" });
  }
});
