/* Load one trusted project configuration in the CLI process before accessing billing. */
import { parseEnv } from "node:util";

import { Effect, FileSystem, Option, Path, Predicate } from "effect";
import { Flag } from "effect/cli";
import { createJiti } from "jiti/static";

import { problem } from "./interaction.ts";

export const projectFlags = {
  cwd: Flag.Directory("cwd", { mustExist: true }).pipe(
    Flag.withDefault("."),
    Flag.withDescription("Project directory"),
  ),
  config: Flag.String("config").pipe(
    Flag.withDescription("Billing module relative to --cwd"),
    Flag.optional,
  ),
};

// @lat: [[cli#Configuration and files]]
export const loadConfiguration = Effect.fnUntraced(function* ({
  cwd,
  config,
}: {
  cwd: string;
  config: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const { resolve, join } = yield* Path.Path;
  const directory = resolve(cwd);
  const path = Option.isSome(config)
    ? resolve(directory, config.value)
    : yield* discover(directory, "Select one with --config.");
  if (!path || !(yield* fs.exists(path)))
    return yield* problem("Billing configuration not found. Use --config or run synza init.");

  // Help and init must work before the project has a native Jazz backend.
  const runtime = yield* Effect.tryPromise({
    try: () => import("synza/effect"),
    catch: (error) => problem("Cannot load the Synza billing runtime.", error),
  });

  const inherited = { ...process.env };
  for (const name of [".env", ".env.local"]) {
    const file = join(directory, name);
    if (!(yield* fs.exists(file))) continue;
    const text = yield* fs.readFileString(file);
    const entries = yield* Effect.try({
      try: () => parseEnv(text),
      catch: (cause) => problem(`Cannot parse ${name}.`, cause),
    });
    for (const [key, value] of Object.entries(entries))
      if (!Object.hasOwn(inherited, key) && value !== undefined) process.env[key] = value;
  }
  const invalid = (error: unknown, fallback: string) =>
    problem(
      Predicate.isTagged(error, "InvalidSynzaConfiguration") &&
        Predicate.hasProperty(error, "field") &&
        typeof error.field === "string" &&
        error.field
        ? `Invalid Synza configuration at ${error.field} in ${path}.`
        : fallback,
      error,
    );
  const module = yield* Effect.tryPromise({
    try: async () => {
      // One process runs one command. Relative host paths (including SQLite) use this same root.
      process.chdir(directory);
      const loader = createJiti(path, {
        tsconfigPaths: true,
        fsCache: false,
        interopDefault: false,
      });
      return loader.import<Record<string, unknown>>(path);
    },
    catch: (error) =>
      invalid(error, `Cannot load ${path}. Check imports and environment variables.`),
  });
  return yield* Effect.try({
    try: () => {
      const selected =
        "billingOptions" in module
          ? module.billingOptions
          : "billing" in module
            ? module.billing
            : module.default;
      const options =
        Predicate.hasProperty(selected, "options") && !("billingOptions" in module)
          ? selected.options
          : selected;
      return { path, runtime, ...runtime.prepareSetup(options) };
    },
    catch: (error) =>
      invalid(error, `Invalid billing configuration in ${path}. Check the exported options.`),
  });
});

export const discover = Effect.fnUntraced(function* (cwd: string, hint: string) {
  const fs = yield* FileSystem.FileSystem;
  const { resolve, join } = yield* Path.Path;
  const matches: string[] = [];
  for (const root of ["", "src"]) {
    for (const folder of [
      "",
      "lib",
      "server",
      "lib/server",
      "utils",
      "server/billing",
      "billing",
    ]) {
      const directory = resolve(cwd, root, folder);
      for (const name of ["billing", "billingOptions"]) {
        const files = yield* Effect.filter(
          ["ts", "js", "mts", "mjs"].map((ext) => join(directory, `${name}.${ext}`)),
          (path) => fs.exists(path),
        );
        if (files.length) {
          matches.push(...files);
          break;
        }
      }
    }
  }
  if (matches.length > 1)
    return yield* problem(`Multiple billing configurations found: ${matches.join(", ")}. ${hint}`);
  return matches[0];
});
