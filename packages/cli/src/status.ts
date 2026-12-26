/* Report independent local and provider evidence without opening a Jazz backend. */
import { createRequire } from "node:module";

import { Console, Effect, FileSystem, Option, Path } from "effect";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { inspectStorage } from "synza/effect";
import type { Diagnostic } from "synza/provider";

import { loadConfiguration, projectFlags } from "./configuration.ts";

// @lat: [[cli#Commands]]
export const status = Command.make(
  "status",
  {
    ...projectFlags,
    json: Flag.Boolean("json").pipe(Flag.withDefault(false)),
    schemaDir: Flag.String("schema-dir").pipe(
      Flag.withDescription("Host Jazz schema directory"),
      Flag.optional,
    ),
  },
  Effect.fnUntraced(function* (flags) {
    const { path, options } = yield* loadConfiguration(flags);
    const storage = yield* inspectStorage(options);
    const provider = options.provider.diagnostics
      ? yield* options.provider.diagnostics()
      : { Provider: { status: "unavailable" } as const };
    const generation =
      options.storage.type === "host" ? yield* checkGeneration(flags.schemaDir) : undefined;
    const checks = {
      Node: process.version,
      Project: process.cwd(),
      Module: path,
      Configuration: "valid",
      Storage: options.storage.type,
      ...(options.storage.type === "host"
        ? { "Host backend": "not loaded (verify storage.load returns { jazz, app })" }
        : {}),
      "Provider schema": format(storage.providerSchema, "compatible with Core"),
      "Jazz generation": generation
        ? format(generation, "current (local files only)")
        : "package-managed",
      "Jazz connectivity": format(storage.connectivity),
      "Pending migrations": format(storage.migrations),
      Plans: options.plans.length,
      Features: new Set(options.plans.flatMap((plan) => plan.includes.map((item) => item.id))).size,
      "Catalog sync": "unavailable",
      ...Object.fromEntries(Object.entries(provider).map(([key, result]) => [key, format(result)])),
    };
    yield* Console.log(
      flags.json
        ? JSON.stringify(checks)
        : Object.entries(checks)
            .map(([name, result]) => `${name}: ${result}`)
            .join("\n"),
    );
  }),
).pipe(
  Command.withDescription(
    "Inspect configuration, Jazz, catalog and provider without preparing storage",
  ),
);

function format({ status, detail }: Diagnostic, success = "ok") {
  const label = status === "ok" ? success : status;
  return detail ? `${label} (${detail})` : label;
}

const checkGeneration = Effect.fnUntraced(
  function* (directory: Option.Option<string>) {
    const fs = yield* FileSystem.FileSystem;
    const { dirname, join, resolve } = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = resolve(Option.getOrElse(directory, () => "."));
    const schema = yield* Effect.findFirst(["", "src", "src/lib"], (dir) =>
      fs.exists(join(root, dir, "schema.ts")),
    );
    if (Option.isNone(schema))
      return { status: "unavailable", detail: "use --schema-dir" } as const;
    const manifest = yield* Effect.try(() =>
      createRequire(join(root, "package.json")).resolve("jazz-tools/package.json"),
    );
    const bin = join(dirname(manifest), "bin/jazz-tools.js");
    if (!(yield* fs.exists(bin)))
      return { status: "unavailable", detail: "install jazz-tools" } as const;
    const code = yield* spawner.exitCode(
      ChildProcess.make(process.execPath, [bin, "generate", "--check", "--schema-dir", root], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }),
    );
    return code === 0
      ? ({ status: "ok" } as const)
      : ({ status: "failed", detail: "run jazz-tools generate --check" } as const);
  },
  Effect.orElseSucceed((): Diagnostic => ({
    status: "unavailable",
    detail: "could not run jazz-tools generate --check",
  })),
);
