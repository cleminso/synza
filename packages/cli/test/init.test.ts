import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NodePath, NodeServices } from "@effect/platform-node";
import { assert, it } from "@effect/vitest";
import { Effect, FileSystem, Redacted } from "effect";
import { CliError, Command } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";
import { afterEach, vi } from "vitest";

import { init } from "#init.ts";
import { route } from "#init/routes.ts";

const { install, approve } = vi.hoisted(() => ({ install: vi.fn(), approve: vi.fn() }));
vi.mock("#interaction.ts", async (original) => ({
  ...(await original<typeof import("#interaction.ts")>()),
  confirm: (message: string) => Effect.succeed(approve(message)),
}));

const projects: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  approve.mockReset();
  install.mockReset();
  for (const cwd of projects.splice(0)) rmSync(cwd, { recursive: true, force: true });
});

function project(dependencies = {}, packageManager?: string) {
  const cwd = mkdtempSync(join(tmpdir(), "synza-"));
  projects.push(cwd);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ dependencies, packageManager }));
  return cwd;
}

const run = Effect.fnUntraced(function* (cwd: string, ...args: string[]) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const command = Command.runWith(init, { version: "test", renderErrors: false });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.provide(NodeServices.layer),
  );
  yield* command(["--cwd", cwd, ...args]).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
      ...spawner,
      exitCode: (cmd) => {
        if (cmd._tag !== "StandardCommand") return Effect.die("Unexpected pipeline");
        const result = install(cmd.command, cmd.args, cmd.options);
        return Effect.succeed(ChildProcessSpawner.ExitCode(result.status));
      },
    }),
    Effect.provide(NodeServices.layer),
  );
  return log.mock.calls.flat().join("\n");
});

const read = (cwd: string, file: string) => readFileSync(join(cwd, file), "utf8");

// @lat: [[cli#Commands]]
it.live("checks all dependency sections by name without comparing versions", () =>
  Effect.gen(function* () {
    const cwd = project();
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        peerDependencies: { synza: "1.0.0" },
        optionalDependencies: { "jazz-tools": "1.0.0" },
        devDependencies: { effect: "catalog:" },
      }),
    );
    const before = read(cwd, "package.json");
    const output = yield* run(cwd, "--yes", "--no-install");
    assert.notInclude(output, "Incompatible");
    assert.include(output.split("\n"), "Install dependencies: npm install @synza/stripe");
    assert.strictEqual(read(cwd, "package.json"), before);
    assert.isEmpty(install.mock.calls);
  }),
);

it.live("rejects a hard-linked scaffold even with explicit replacement", () =>
  Effect.gen(function* () {
    const cwd = project();
    writeFileSync(join(cwd, "original"), "preserve");
    linkSync(join(cwd, "original"), join(cwd, "plans.ts"));
    yield* Effect.flip(run(cwd, "--yes", "--no-install", "--replace", "plans.ts"));
    assert.strictEqual(read(cwd, "original"), "preserve");
    assert.isFalse(existsSync(join(cwd, "billing.ts")));
  }),
);

// @lat: [[cli#Host-managed generation]]
it.live("host scaffolding leaves Jazz, credentials and routes to the host", () =>
  Effect.gen(function* () {
    const cwd = project();
    writeFileSync(join(cwd, ".env"), "STRIPE_SECRET_KEY=private");
    const output = yield* run(cwd, "--yes", "--storage", "host", "--no-install");
    assert.include(output, "@synza/stripe/schema");
    assert.include(output, "jazz-tools generate");
    assert.include(output, "billing.handler(request)");
    assert.notInclude(output, "private");
    assert.strictEqual(read(cwd, ".env"), "STRIPE_SECRET_KEY=private");
    assert.include(read(cwd, ".env.example"), "STRIPE_SECRET_KEY=");
    assert.include(read(cwd, "billing.ts"), 'type: "host"');
    assert.include(read(cwd, "billing.ts"), 'secretKey: required("STRIPE_SECRET_KEY")');
    assert.notInclude(read(cwd, "billing.ts"), 'from "stripe"');
    assert.include(read(cwd, "billingClient.ts"), "import type { billing }");
    assert.include(read(cwd, "billing.ts"), 'import { plans } from "./plans";');
    assert.include(read(cwd, "plans.ts"), "export const plans =");
    assert.include(read(cwd, "plans.ts"), 'import { plan } from "synza";');
    assert.isFalse(existsSync(join(cwd, "catalog.ts")));
    assert.isFalse(existsSync(join(cwd, "data")));
    assert.isEmpty(install.mock.calls);
    assert.isEmpty(approve.mock.calls);
  }),
);

it.live.each([
  ["next", "src/app/api/synza/[...all]/route.ts"],
  ["astro", "src/pages/api/synza/[...all].ts"],
  ["@remix-run/server-runtime", "app/routes/api.synza.$.ts"],
  ["react-router", "app/routes/api.synza.$.ts"],
  ["nuxt", "server/api/synza/[...all].ts"],
  ["@sveltejs/kit", "src/routes/api/synza/[...all]/+server.ts"],
  ["@solidjs/start", "src/routes/api/synza/*all.ts"],
  ["@tanstack/react-start", "src/routes/api/synza/$.ts"],
])("%s forwards requests to the server", ([name, path]) =>
  Effect.gen(function* () {
    const cwd = project({ [name]: "latest" });
    mkdirSync(join(cwd, "src/app"), { recursive: true });
    yield* run(cwd, "--yes", "--storage", "remote", "--no-install");
    assert.include(read(cwd, path), "billing.handler(");
    assert.include(read(cwd, "src/billing.ts"), "JAZZ_APP_ID");
    assert.include(read(cwd, ".env.example"), "JAZZ_SECRET=");
  }),
);

// @lat: [[cli#Configuration and files]]
it.live("reruns preserve edits, identical files and credentials", () =>
  Effect.gen(function* () {
    const cwd = project();
    yield* run(cwd, "--yes", "--no-install");
    assert.include(read(cwd, "billing.ts"), 'type: "sqlite"');
    const client = join(cwd, "billingClient.ts");
    const modified = statSync(client).mtimeMs;
    writeFileSync(join(cwd, "billing.ts"), "throw Error('do not import')");
    writeFileSync(join(cwd, ".env.example"), "private");
    yield* run(cwd, "--yes", "--no-install");
    assert.include(read(cwd, "billing.ts"), "do not import");
    assert.strictEqual(read(cwd, ".env.example"), "private");
    assert.strictEqual(statSync(client).mtimeMs, modified);
    yield* run(cwd, "--yes", "--no-install", "--replace", "billing.ts");
    assert.include(read(cwd, "billing.ts"), "createSynza");
    assert.strictEqual(read(cwd, ".env.example"), "private");
    yield* Effect.flip(run(cwd, "--yes", "--no-install", "--replace", "package.json"));
  }),
);

// @lat: [[cli#Configuration and files]]
it.effect("uses Windows separators for route files but not imports", () =>
  Effect.gen(function* () {
    const endpoint = yield* route("C:\\project", new Set(["astro"]), "src\\billing.ts").pipe(
      Effect.provide([NodePath.layerWin32, FileSystem.layerNoop({})]),
    );
    assert.strictEqual(endpoint?.path, "src\\pages\\api\\synza\\[...all].ts");
    assert.include(endpoint?.content ?? "", 'from "../../../billing"');
  }),
);

it.live("preserves a file that blocks a route directory", () =>
  Effect.gen(function* () {
    const cwd = project({ astro: "*" });
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "src/pages"), "host file");
    const failure = yield* Effect.flip(run(cwd, "--yes", "--no-install"));
    assert.instanceOf(failure, CliError.UserError);
    assert.strictEqual(failure.message, "Expected a project directory.");
    assert.strictEqual(read(cwd, "src/pages"), "host file");
    assert.isFalse(existsSync(join(cwd, "src/billing.ts")));
  }),
);

it.live("refuses symlinked route directories before writing", () =>
  Effect.gen(function* () {
    const cwd = project({ next: "latest" });
    const outside = project();
    symlinkSync(outside, join(cwd, "app"));
    yield* Effect.flip(run(cwd, "--yes", "--no-install"));
    assert.isFalse(existsSync(join(outside, "api")));
    assert.isFalse(existsSync(join(cwd, "billing.ts")));
  }),
);

it.live.each(["billing.js", "billing.mts", "billing.mjs"])("does not shadow %s", (name) =>
  Effect.gen(function* () {
    const cwd = project();
    writeFileSync(join(cwd, name), "throw Error('host code')");
    const output = yield* run(cwd, "--yes", "--no-install");
    assert.include(output, "billing.handler(request)");
    assert.isFalse(existsSync(join(cwd, "billing.ts")));
  }),
);

it.live("does not shadow extracted options or assume their export shape", () =>
  Effect.gen(function* () {
    const cwd = project();
    writeFileSync(join(cwd, "billingOptions.ts"), "throw Error('host code')");
    const output = yield* run(cwd, "--yes", "--no-install");
    assert.isFalse(existsSync(join(cwd, "billing.ts")));
    assert.include(output, "createSynza(billingOptions)");
    assert.strictEqual(read(cwd, "billingOptions.ts"), "throw Error('host code')");
  }),
);

it.live("never assumes a named billing export in a host server", () =>
  Effect.gen(function* () {
    const cwd = project({ next: "*" });
    mkdirSync(join(cwd, "app"));
    const source = 'import { createSynza } from "synza"; export default createSynza(options);';
    writeFileSync(join(cwd, "billing.ts"), source);
    const output = yield* run(cwd, "--yes", "--no-install");
    assert.strictEqual(read(cwd, "billing.ts"), source);
    assert.notInclude(read(cwd, "billingClient.ts"), "import type { billing }");
    assert.isFalse(existsSync(join(cwd, "app/api")));
    assert.include(output, "billing.handler(request)");
  }),
);

it.live("reports ambiguous configuration before writing or installing", () =>
  Effect.gen(function* () {
    const cwd = project();
    mkdirSync(join(cwd, "src"));
    writeFileSync(join(cwd, "billing.ts"), "host");
    writeFileSync(join(cwd, "src/billingOptions.ts"), "options");
    const failure = yield* Effect.flip(run(cwd, "--yes"));
    assert.instanceOf(failure, CliError.UserError);
    assert.include(String(failure), "Multiple billing configurations");
    assert.notInclude(String(failure), "--config");
    assert.isFalse(existsSync(join(cwd, ".env.example")));
    assert.isEmpty(install.mock.calls);
  }),
);

it.live("uses a discovered server and reports manual mounting for Next Pages", () =>
  Effect.gen(function* () {
    const cwd = project({ next: "*" });
    mkdirSync(join(cwd, "lib"));
    mkdirSync(join(cwd, "pages"));
    writeFileSync(join(cwd, "lib/billing.ts"), "host");
    const output = yield* run(cwd, "--yes", "--no-install");
    assert.strictEqual(read(cwd, "lib/billing.ts"), "host");
    assert.include(read(cwd, "lib/billingClient.ts"), "createSynzaClient");
    assert.include(output, "billing.handler(request)");
    assert.isFalse(existsSync(join(cwd, "app")));
  }),
);

it.live("declining scaffold approval skips installation and writes", () =>
  Effect.gen(function* () {
    const cwd = project();
    approve.mockReturnValue(false);
    yield* run(cwd);
    assert.isFalse(existsSync(join(cwd, "billing.ts")));
    assert.isEmpty(install.mock.calls);
  }),
);

it.live("reports failed installation from a detected lockfile", () =>
  Effect.gen(function* () {
    const cwd = project();
    writeFileSync(join(cwd, "yarn.lock"), "");
    install.mockReturnValue({ status: 1 });
    const error = yield* Effect.flip(run(cwd, "--yes"));
    assert.instanceOf(error, CliError.UserError);
    assert(Redacted.isRedacted(error.cause));
    assert.strictEqual(Redacted.value(error.cause), 1);
    assert.include(String(error), "yarn add");
  }),
);

// @lat: [[cli#Non-interactive approval]]
it.live("install approval is separate from scaffold approval", () =>
  Effect.gen(function* () {
    const cwd = project({ synza: "*" }, "pnpm@10");
    approve.mockReturnValueOnce(true).mockReturnValueOnce(false);
    yield* run(cwd);
    assert.lengthOf(approve.mock.calls, 2);
    assert.isEmpty(install.mock.calls);
    assert.isTrue(existsSync(join(cwd, "billing.ts")));
    install.mockReturnValue({ status: 0 });
    yield* run(cwd, "--yes");
    const [manager, args, options] = install.mock.calls[0];
    assert.strictEqual(manager, "pnpm");
    assert.strictEqual(args[0], "add");
    assert.sameMembers(args.slice(1), [
      "@synza/stripe",
      "effect@^4.2.2",
      "jazz-tools@2.0.0-beta.11",
    ]);
    assert.strictEqual(options.cwd, cwd);
  }),
);
