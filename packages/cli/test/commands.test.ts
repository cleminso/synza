import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

const entry = join(import.meta.dirname, "../src/index.ts");

// @lat: [[cli#Commands]]
it("generates a server, client and Next route that type-check against the installed SDKs", async () => {
  const { cwd, run, cleanup } = await project();
  try {
    await mkdir(join(cwd, "app"));
    await writeFile(join(cwd, "package.json"), JSON.stringify({ dependencies: { next: "*" } }));
    await run("init", "--no-install", "--yes");
    const compiler = join(import.meta.dirname, "../../../node_modules/typescript/bin/tsc");
    await promisify(execFile)(
      process.execPath,
      [
        compiler,
        "--ignoreConfig",
        "--noEmit",
        "--strict",
        "--module",
        "esnext",
        "--moduleResolution",
        "bundler",
        "--target",
        "es2022",
        "--skipLibCheck",
        "--allowImportingTsExtensions",
        "--types",
        "node",
        "billingClient.ts",
        "app/api/synza/[...all]/route.ts",
      ],
      { cwd },
    );
  } finally {
    await cleanup();
  }
}, 30000);

async function project() {
  // Resolve the real workspace Stripe package and its peers, without installing a fixture.
  const root = await mkdtemp(join(tmpdir(), "synza-cli-"));
  const cwd = join(root, "app");
  const modules = join(root, "node_modules");
  const stripe = join(import.meta.dirname, "../../stripe");
  await mkdir(cwd);
  await mkdir(join(modules, "@synza"), { recursive: true });
  await symlink(stripe, join(modules, "@synza/stripe"), "junction");
  await symlink(
    join(import.meta.dirname, "../../../node_modules/@types"),
    join(modules, "@types"),
    "junction",
  );
  for (const name of ["synza", "stripe", "effect", "jazz-tools"])
    await symlink(join(stripe, "node_modules", name), join(modules, name), "junction");
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [entry, ...args, "--cwd", cwd], {
      env: { ...process.env, CLI_INHERITED: "parent" },
    });
  return { cwd, run, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const config = `
import { createSynza } from "synza";
import { plan } from "synza/catalog";
import { stripe } from "@synza/stripe";
import { stripeClient } from ${JSON.stringify(join(import.meta.dirname, "../../stripe/test/customer/client.ts"))};
const provider = stripe({
  account: "acct_test", webhookSecret: "whsec_test", livemode: false,
  client: stripeClient(() => new Response("{}", { status: 403 })),
});
export const billing = createSynza({
  provider, plans: [plan({ id: "free" })],
  storage: { type: "sqlite", path: "./store" },
});`;

// @lat: [[cli#Commands]]
it("leaves remote migration inspection to Jazz", async () => {
  const { cwd, run, cleanup } = await project();
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.end();
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP");
    await writeFile(
      join(cwd, "billing.ts"),
      config.replace(
        'type: "sqlite", path: "./store"',
        `type: "remote", url: "http://127.0.0.1:${address.port}/core", appId: "project", secret: "private-jazz"`,
      ),
    );
    const { stdout } = await run("status");
    expect(requests).toEqual([]);
    expect(stdout).toContain("Jazz connectivity: unavailable");
    expect(stdout).toContain("Pending migrations: unavailable");
    expect(stdout).not.toContain("private-jazz");
  } finally {
    server.close();
    await cleanup();
  }
}, 15000);

// @lat: [[cli#Commands]]
it("distinguishes missing Jazz tooling from a negative or successful read-only check", async () => {
  const { cwd, run, cleanup } = await project();
  try {
    await writeFile(
      join(cwd, "billing.ts"),
      config.replace(
        'type: "sqlite", path: "./store"',
        'type: "host", load: () => { throw Error("must not open") }',
      ),
    );
    await writeFile(join(cwd, "schema.ts"), "");
    const tool = join(cwd, "node_modules/jazz-tools");
    await mkdir(join(tool, "bin"), { recursive: true });
    await writeFile(join(tool, "package.json"), "{}");
    const check = async () => JSON.parse((await run("status", "--json")).stdout)["Jazz generation"];
    expect(await check()).toMatch(/^unavailable/);
    const bin = join(tool, "bin/jazz-tools.js");
    await writeFile(bin, "process.exit(1)");
    expect(await check()).toMatch(/^failed/);
    await writeFile(
      bin,
      `process.exit(JSON.stringify(process.argv.slice(2)) === JSON.stringify(["generate","--check","--schema-dir",process.cwd()]) ? 0 : 1)`,
    );
    expect(await check()).toMatch(/^current/);
  } finally {
    await cleanup();
  }
}, 30000);

it("identifies missing project directories and invalid configuration fields without values", async () => {
  const { cwd, run, cleanup } = await project();
  try {
    await expect(
      promisify(execFile)(process.execPath, [entry, "status", "--cwd", join(cwd, "missing")]),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("Path does not exist") });
    await writeFile(
      join(cwd, "billing.ts"),
      config.replace('plans: [plan({ id: "free" })]', 'plans: "sensitive"'),
    );
    const status = run("status");
    await expect(status).rejects.toMatchObject({ stderr: expect.stringContaining("plans") });
    await expect(status).rejects.toMatchObject({
      stderr: expect.not.stringContaining("sensitive"),
    });
  } finally {
    await cleanup();
  }
}, 15000);

// @lat: [[cli#Configuration and files]]
it("discovers separate options and refuses ambiguous imports before executing code", async () => {
  const { cwd, run, cleanup } = await project();
  try {
    await mkdir(join(cwd, "src/lib"), { recursive: true });
    await writeFile(
      join(cwd, "src/lib/billingOptions.ts"),
      config
        .replace("export const billing = createSynza(", "export const billingOptions = (")
        .replace(
          'type: "sqlite", path: "./store"',
          'type: "host", load: () => { throw Error("no host") }',
        ),
    );
    const { stdout } = await run("status", "--json");
    expect(JSON.parse(stdout)).toMatchObject({ Storage: "host", Configuration: "valid" });
    await writeFile(
      join(cwd, "billing.ts"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(cwd, "opened"))}, "");`,
    );
    await expect(run("status")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("--config"),
    });
    expect(await readdir(cwd)).not.toContain("opened");
    await expect(run("push", "--yes", "--config", "missing.ts")).rejects.toMatchObject({ code: 1 });
    expect(await readdir(cwd)).not.toContain("opened");
  } finally {
    await cleanup();
  }
}, 20000);

// @lat: [[cli#Configuration and files]]
it("validates raw options once for a standalone preview", async () => {
  const { cwd, run, cleanup } = await project();
  try {
    await writeFile(
      join(cwd, "billingOptions.ts"),
      config
        .replace(
          "export const billing = createSynza(",
          `provider.validatePrice = () => console.log("validated price");
       export const billingOptions = (`,
        )
        .replace('id: "free"', 'id: "paid", prices: [{ amount: 1 }]'),
    );
    const { stdout } = await run("push", "--preview", "--yes");
    expect(stdout.match(/validated price/g)).toHaveLength(1);
    expect(stdout).toContain("create paid");
  } finally {
    await cleanup();
  }
}, 15000);

// @lat: [[cli#Storage authorization and preview]]
it("previews without publication and reopens the same SQLite store after push", async () => {
  const { cwd, run, cleanup } = await project();
  try {
    await writeFile(join(cwd, "billing.ts"), config);
    await expect(run("push")).rejects.toMatchObject({ code: 1 });
    expect(await readdir(cwd)).toEqual(["billing.ts"]);
    expect((await run("push", "--preview", "--yes")).stdout).toContain("create");
    expect(await readdir(cwd)).toContain("store");
    expect((await run("push", "--yes")).stdout).toContain("create");
    expect((await run("push", "--preview", "--yes")).stdout).toContain("unchanged");
  } finally {
    await cleanup();
  }
}, 30000);

// @lat: [[cli#Configuration and files]]
it("loads the selected project environment before import without opening storage", async () => {
  const { cwd, run, cleanup } = await project();
  try {
    await writeFile(join(cwd, ".env"), "CLI_INHERITED=base\nCLI_LOCAL=base\nCLI_BASE=base");
    await writeFile(join(cwd, ".env.local"), "CLI_INHERITED=local\nCLI_LOCAL=local");
    await writeFile(
      join(cwd, "billing.ts"),
      `
      if (process.env.CLI_INHERITED !== "parent" || process.env.CLI_LOCAL !== "local" ||
          process.env.CLI_BASE !== "base") throw new Error("wrong precedence");
      ${config}`,
    );
    const { stdout, stderr } = await run("status", "--json");
    expect(JSON.parse(stdout)).toMatchObject({
      Configuration: "valid",
      "Catalog sync": "unavailable",
    });
    expect(stdout + stderr).not.toContain("whsec_test");
    expect(await readdir(cwd)).not.toContain("store");
    await writeFile(join(cwd, "bad.ts"), `export const billingOptions = null;\n${config}`);
    await expect(run("status", "--config", "bad.ts")).rejects.toMatchObject({ code: 1 });
    await writeFile(join(cwd, "bad.ts"), `throw new Error("do-not-print-this")`);
    await expect(run("status", "--config", "bad.ts")).rejects.toMatchObject({
      code: 1,
      stderr: expect.not.stringContaining("do-not-print-this"),
    });
  } finally {
    await cleanup();
  }
}, 30000);
