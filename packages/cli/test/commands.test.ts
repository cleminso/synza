import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, it, onTestFinished } from "vitest";

import { stripeClient } from "../../stripe/test/customer/client.ts";
import { localWebhook } from "../src/localWebhook.ts";

const entry = join(import.meta.dirname, "../src/index.ts");

// @lat: [[cli#Commands]]
it("scaffolds a project with the executable shipped in synza", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "synza-packed-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const exec = promisify(execFile);
  const sdk = join(import.meta.dirname, "../../synza");
  const modules = join(cwd, "node_modules");
  const installed = join(modules, "synza");
  await mkdir(installed, { recursive: true });
  await writeFile(join(cwd, "package.json"), "{}");
  const archive = join(cwd, "synza.tgz");
  await exec("pnpm", ["pack", "--out", archive], { cwd: sdk });
  await exec("tar", ["-xzf", archive, "--strip-components=1", "-C", installed]);
  const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
  expect(manifest.name).toBe("synza");
  expect({
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
    ...manifest.peerDependencies,
  }).not.toHaveProperty("@synza/cli");
  expect(manifest.bin?.synza).toBeTypeOf("string");
  const executable = join(installed, manifest.bin.synza);
  // Scaffolding must not load Jazz or a provider from the workspace.
  await symlink(join(sdk, "node_modules/effect"), join(modules, "effect"), "junction");
  await exec(executable, ["init", "--yes", "--no-install"], { cwd });
  expect(await readFile(join(cwd, "billing.ts"), "utf8")).toContain("createSynza(");

  await symlink(join(sdk, "node_modules/jazz-tools"), join(modules, "jazz-tools"), "junction");
  await writeFile(join(cwd, "billing.ts"), config);
  const { stdout } = await exec(executable, ["status", "--json"], { cwd });
  expect(JSON.parse(stdout)).toMatchObject({ Configuration: "valid", Storage: "sqlite" });
}, 30000);

// @lat: [[cli#Commands]]
it("shows implicit help without failing and rejects unknown commands", async () => {
  const exec = promisify(execFile);
  expect((await exec(process.execPath, [entry])).stdout).toContain("synza <subcommand>");
  await expect(exec(process.execPath, [entry, "unknown"])).rejects.toMatchObject({ code: 1 });
});

it.each(["replay", "listen"])(
  "rejects an invalid %s URL before importing project code",
  async (command) => {
    const { cwd, run, cleanup } = await project(replayEnv);
    onTestFinished(cleanup);
    await writeFile(
      join(cwd, "billing.ts"),
      `import { writeFileSync } from "node:fs";
    writeFileSync("imported", "");`,
    );
    await expect(
      run(
        command,
        ...(command === "replay" ? ["evt_sample"] : []),
        "--forward-to",
        "http://localhost",
      ),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("HTTP loopback"),
    });
    expect(await readdir(cwd)).toEqual(["billing.ts"]);
  },
);

// @lat: [[cli#Commands]]
it("type-checks a generated Next app without a direct Stripe SDK dependency", async () => {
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

async function project(env: NodeJS.ProcessEnv = {}) {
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
  for (const name of ["synza", "effect", "jazz-tools"])
    await symlink(join(stripe, "node_modules", name), join(modules, name), "junction");
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [entry, ...args, "--cwd", cwd], {
      env: { ...process.env, CLI_INHERITED: "parent", ...env },
    });
  return { cwd, run, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const config = billingConfig();

function billingConfig(
  respond = '() => new Response("{}", { status: 403 })',
  scope?: string,
  server = "synza",
) {
  return `
import { createSynza } from "${server}";
import { plan } from "synza";
import { stripeProvider } from ${JSON.stringify(join(import.meta.dirname, "../../stripe/src/setup/provider.ts"))};
import { stripeClient } from ${JSON.stringify(join(import.meta.dirname, "../../stripe/test/customer/client.ts"))};
const provider = stripeProvider({
  account: "acct_test", webhookSecret: "whsec_test", livemode: false,
  client: stripeClient(${respond}, ${JSON.stringify(scope)}),
});
export const billing = createSynza({
  provider, plans: [plan({ id: "free" })],
  storage: { type: "sqlite", path: "./store" },
});`;
}

const replayEnv = {
  NODE_ENV: "test",
  STRIPE_SECRET_KEY: "rk_test_replay",
  STRIPE_WEBHOOK_SECRET: "whsec_test",
};

const listenerUrl = "http://127.0.0.1:3000/synza/webhook";
const listenerResponse = `async (method, path, _, headers) => {
  const { appendFileSync } = await import("node:fs");
  appendFileSync("requests", method + " " + path + "\\n");
  if (method !== "GET" || headers.get("authorization") !== "Bearer rk_test_replay")
    return new Response("", { status: 403 });
  if (path === "/v1/account") return Response.json({ id: "acct_test" });
  if (path === "/v1/balance") return Response.json({ livemode: false });
  return new Response("", { status: 404 });
}`;
const listenerConfig = billingConfig(listenerResponse);

async function listenerProject(
  script: string,
  source = listenerConfig,
  env: NodeJS.ProcessEnv = {},
) {
  const environment = {
    ...replayEnv,
    STRIPE_API_KEY: "wrong",
    STRIPE_DEVICE_NAME: "synza-test-device",
    XDG_CONFIG_HOME: "/test-config",
    ...env,
    PATH: "",
  };
  const { cwd, run, cleanup } = await project(environment);
  onTestFinished(cleanup);
  environment.PATH = cwd;
  await writeFile(join(cwd, "billing.ts"), source);
  await writeFile(
    join(cwd, "stripe"),
    `#!${process.execPath}
    const { writeFileSync } = require("node:fs");
    writeFileSync("started", JSON.stringify(process.argv.slice(2)));
    console.error("whsec_hidden");
    console.log(process.env.STRIPE_API_KEY);
    ${script}`,
    { mode: 0o755 },
  );
  return { cwd, run };
}

// @lat: [[webhookDelivery#Local listening]]
it("starts Stripe CLI with only the verified test key and supported account events", async () => {
  const { cwd, run } = await listenerProject(`
    if (process.env.STRIPE_DEVICE_NAME !== "synza-test-device" ||
        process.env.XDG_CONFIG_HOME !== "/test-config") process.exit(4);
    if (process.env.STRIPE_API_KEY !== "rk_test_replay" ||
        process.env.STRIPE_SECRET_KEY || process.env.STRIPE_WEBHOOK_SECRET) process.exit(2);
  `);
  const { stdout, stderr } = await run("listen", "--forward-to", listenerUrl);
  expect(stdout + stderr).not.toMatch(/whsec_hidden|rk_test_replay/);
  const args: string[] = JSON.parse(await readFile(join(cwd, "started"), "utf8"));
  expect(args[0]).toBe("listen");
  expect(args).not.toContain("--live");
  expect(args).not.toContain("--latest");
  expect(args.join(" ")).not.toContain("rk_test_replay");
  expect(args[args.indexOf("--forward-to") + 1]).toBe(listenerUrl);
  expect(args[args.indexOf("--events-from") + 1]).toBe("@self");
  const events = args[args.indexOf("--events") + 1]!.split(",");
  // @lat: [[webhook#Supported events]]
  expect(events.sort()).toEqual(
    [
      "checkout.session.completed",
      "checkout.session.async_payment_succeeded",
      "checkout.session.async_payment_failed",
      "payment_intent.succeeded",
      "payment_intent.payment_failed",
      "payment_intent.canceled",
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
      "customer.subscription.paused",
      "customer.subscription.resumed",
      "customer.subscription.pending_update_applied",
      "customer.subscription.pending_update_expired",
      "invoice.finalized",
      "invoice.updated",
      "invoice.paid",
      "invoice.payment_failed",
      "invoice.voided",
      "invoice.marked_uncollectible",
      "invoice.payment_action_required",
      "invoice.finalization_failed",
      "customer.updated",
      "payment_method.attached",
      "payment_method.updated",
      "payment_method.automatically_updated",
      "payment_method.detached",
      "subscription_schedule.updated",
      "subscription_schedule.released",
      "subscription_schedule.completed",
      "subscription_schedule.canceled",
      "subscription_schedule.aborted",
    ].sort(),
  );
  const requests = await readFile(join(cwd, "requests"), "utf8");
  expect(requests.trim().split("\n").sort()).toEqual(["GET /v1/account", "GET /v1/balance"]);
  expect(await readdir(cwd)).not.toContain("store");
});

// @lat: [[cli#Listener configuration]]
it.each([
  [listenerConfig, { NODE_ENV: "production" }, listenerUrl, "NODE_ENV"],
  [listenerConfig, {}, "http://example.org", "loopback"],
  [listenerConfig, { STRIPE_SECRET_KEY: "sk_live_wrong" }, listenerUrl, "test"],
  [listenerConfig.replace("acct_test", "acct_other"), {}, listenerUrl, "account"],
  [listenerConfig.replace("livemode: false", "livemode: true"), {}, listenerUrl, "test"],
  [
    listenerConfig.replace("json({ livemode: false", "json({ livemode: true"),
    {},
    listenerUrl,
    "mode",
  ],
  [config, {}, listenerUrl, "account"],
] as const)(
  "refuses unsafe listening %# before starting Stripe CLI",
  async (source, env, url, reason) => {
    const { cwd, run } = await listenerProject("", source, env);
    await expect(run("listen", "--forward-to", url)).rejects.toMatchObject({
      stderr: expect.stringContaining(reason),
    });
    expect(await readdir(cwd)).not.toContain("started");
  },
);

// @lat: [[cli#Acceptance scenarios]]
it.each(["stripeAccount", "stripeContext"])(
  "rejects a client scoped by %s instead of the key's own account",
  async (field) => {
    const source = billingConfig(listenerResponse, field);
    const { cwd, run } = await listenerProject("", source);
    await expect(run("listen", "--forward-to", listenerUrl)).rejects.toMatchObject({
      stderr: expect.stringContaining("account"),
    });
    expect(await readdir(cwd)).not.toContain("started");
  },
);

// @lat: [[cli#Acceptance scenarios]]
it("reports a missing Stripe CLI", async () => {
  const { cwd, run } = await listenerProject("");
  await rm(join(cwd, "stripe"));
  await expect(run("listen", "--forward-to", listenerUrl)).rejects.toMatchObject({
    stderr: expect.stringContaining("Cannot run Stripe CLI"),
  });
});

// @lat: [[cli#Acceptance scenarios]]
it("reports Stripe CLI failure without forwarding its output", async () => {
  const { run } = await listenerProject("process.exit(3)");
  const result = run("listen", "--forward-to", listenerUrl);
  await expect(result).rejects.toMatchObject({
    stdout: expect.not.stringMatching(/rk_test_replay|whsec_hidden/),
    stderr: expect.not.stringMatching(/rk_test_replay|whsec_hidden/),
  });
  await expect(result).rejects.toMatchObject({ stderr: expect.stringMatching(/Stripe CLI.*3/) });
});

// @lat: [[cli#Acceptance scenarios]]
it("stops the active listener on interruption", async () => {
  const { cwd, run } = await listenerProject(`
    process.on("SIGTERM", () => { writeFileSync("stopped", ""); process.exit(0); });
    setTimeout(() => process.exit(1), 5000);
    process.kill(process.ppid, "SIGINT");
  `);
  await run("listen", "--forward-to", listenerUrl).catch(() => undefined);
  expect(await readdir(cwd)).toContain("stopped");
}, 10000);

// @lat: [[webhookDelivery#Local test replay]]
it("accepts only literal HTTP loopback destinations", () => {
  const url = "http://[::1]:3000/synza/webhook";
  expect(localWebhook(url)?.href).toBe(url);
  for (const target of [
    "https://127.0.0.1",
    "http://localhost",
    "http://127.1",
    "http://0x7f000001",
    "http://127.0.0.1.example.org",
    "http://user@127.0.0.1",
    "http://127.0.0.1@other.test",
    `${url}?`,
    `${url}#`,
    `${url}?secret=query`,
    `${url}#fragment`,
    "http://[::2]",
  ])
    expect(localWebhook(target), target).toBeUndefined();
});

// @lat: [[webhookDelivery#Local test replay]]
it.each([
  ["production", "http://127.0.0.1", "NODE_ENV"],
  ["development", "http://localhost", "HTTP loopback"],
])(
  "checks replay policy before retrieval in %s",
  async (NODE_ENV, url, message) => {
    const { cwd, run, cleanup } = await project({ ...replayEnv, NODE_ENV });
    try {
      await writeFile(
        join(cwd, "billing.ts"),
        `
      import { writeFileSync } from "node:fs";
      ${billingConfig('() => { writeFileSync("retrieved", ""); return new Response("{}", {status:403}); }')}
    `,
      );
      await expect(run("replay", "evt_sample", "--forward-to", url, "--yes")).rejects.toMatchObject(
        {
          stderr: expect.stringContaining(message),
        },
      );
      expect(await readdir(cwd)).toEqual(["billing.ts"]);
    } finally {
      await cleanup();
    }
  },
  15000,
);

// @lat: [[webhookDelivery#Local test replay]]
it("requires confirmation before retrieval", async () => {
  const { cwd, run, origin, deliveries } = await replayProject();
  await expect(
    run("replay", "evt_sample", "--forward-to", `${origin}/synza/webhook`),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("Confirmation requires a terminal. Use --yes"),
  });
  expect(await readdir(cwd)).toEqual(["billing.ts"]);
  expect(deliveries).toHaveLength(0);
}, 15000);

it("reports denied retrieval without sending or printing private data", async () => {
  const { cwd, run, origin, deliveries } = await replayProject();
  const denied = run("replay", "evt_denied", "--forward-to", `${origin}/synza/webhook`, "--yes");
  const privateData = /private-payload|whsec_test|rk_test_replay|acknowledged/;
  await expect(denied).rejects.toMatchObject({
    code: 1,
    stdout: expect.not.stringMatching(privateData),
    stderr: expect.not.stringMatching(privateData),
  });
  await expect(denied).rejects.toMatchObject({
    stderr: expect.stringContaining("Could not retrieve the Stripe test event"),
  });
  expect(deliveries).toHaveLength(0);
  expect(await readdir(cwd)).not.toContain("store");
}, 15000);

it("sends one signed snapshot directly without opening storage", async () => {
  const { cwd, run, origin, deliveries, event } = await replayProject();
  const { stdout, stderr } = await run(
    "replay",
    event.id,
    "--forward-to",
    `${origin}/synza/webhook`,
    "--yes",
  );
  expect(stdout).toContain("acknowledged");
  expect(stdout + stderr).not.toMatch(/private response|whsec_test|rk_test_replay|Élodie/);
  expect(deliveries).toHaveLength(1);
  const [delivery] = deliveries;
  expect(delivery.url).toBe("/synza/webhook");
  const client = stripeClient(() => {
    throw Error("No provider requests");
  });
  const snapshot = await client.webhooks.constructEventAsync(
    delivery.body,
    delivery.signature,
    "whsec_test",
  );
  expect(snapshot).toEqual({ ...event, account: "acct_test", api_version: expect.any(String) });
  expect(await readdir(cwd)).not.toContain("store");
}, 15000);

it("rejects a webhook redirect without following it or printing its body", async () => {
  const { cwd, run, origin, deliveries } = await replayProject();
  const redirect = run("replay", "evt_sample", "--forward-to", `${origin}/redirect`, "--yes");
  await expect(redirect).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("307"),
  });
  await expect(redirect).rejects.toMatchObject({
    stderr: expect.not.stringContaining("private response"),
  });
  expect(deliveries.map((d) => d.url)).toEqual(["/redirect"]);
  expect(await readdir(cwd)).not.toContain("store");
}, 15000);

// @lat: [[webhookDelivery#Local test replay]]
it("reports missing acknowledgment without retrying a stalled delivery", async () => {
  const { run, origin, deliveries } = await replayProject();
  await expect(
    run("replay", "evt_sample", "--forward-to", `${origin}/stall`, "--yes"),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("No webhook acknowledgment"),
  });
  expect(deliveries.map((d) => d.url)).toEqual(["/stall"]);
}, 20000);

async function replayProject() {
  const deliveries: { url?: string; body: string; signature: string }[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      deliveries.push({
        url: request.url,
        body,
        signature: String(request.headers["stripe-signature"]),
      });
      if (request.url === "/stall") return;
      if (request.url === "/redirect") response.writeHead(307, { location: "/unexpected" });
      else response.writeHead(200);
      response.end("private response");
    });
  }).listen(0, "127.0.0.1");
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP");
  const origin = `http://127.0.0.1:${address.port}`;
  // A proxy receives an absolute URL, not the expected local request path.
  const { cwd, run, cleanup } = await project({
    ...replayEnv,
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: origin,
    http_proxy: origin,
    NO_PROXY: "",
    no_proxy: "",
  });
  onTestFinished(cleanup);
  const event = {
    object: "event",
    id: "evt_sample",
    type: "customer.updated",
    created: 123,
    livemode: false,
    account: null,
    data: { object: { object: "customer", id: "cus_sample", name: "Élodie" } },
    request: { id: "req_sample", idempotency_key: "original" },
  };
  await writeFile(
    join(cwd, "billing.ts"),
    `
      import { apiVersion } from "@synza/stripe";
      import { writeFileSync } from "node:fs";
      ${billingConfig(
        `(method,path,query,headers) => {
        writeFileSync("retrieved", "");
        if (method !== "GET" || headers.get("stripe-version") !== apiVersion ||
          headers.get("authorization") !== "Bearer rk_test_replay") return new Response("{}", {status:403});
        if (path === "/v1/account") return Response.json({id:"acct_test"});
        if (path === "/v1/events/evt_sample") return Response.json({ ...${JSON.stringify(event)}, api_version:apiVersion });
        if (path === "/v1/events/evt_denied") return Response.json({error:{message:"private-payload whsec_test rk_test_replay"}}, {status:403});
        return new Response("{}", {status:404});
      }`,
      )}
    `,
  );
  return { cwd, run, origin, deliveries, event };
}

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
it.each(["raw", "instance", "effect"])(
  "validates %s options once and shows pending changes before a failed publication",
  async (kind) => {
    const { cwd, run, cleanup } = await project();
    try {
      await writeFile(
        join(cwd, kind === "effect" ? "billing.ts" : "billingOptions.ts"),
        (kind === "effect" ? billingConfig(undefined, undefined, "synza/effect") : config)
          .replace(
            "export const billing = createSynza(",
            `provider.validatePrice = () => console.log("validated price");
       ${kind === "raw" ? "export const billingOptions = (" : "export const billing = createSynza("}`,
          )
          .replace('id: "free"', 'id: "paid", prices: [{ amount: 1 }]'),
      );
      const publication = run("push", "--yes");
      await expect(publication).rejects.toMatchObject({
        code: 1,
        stderr: expect.not.stringContaining("--preview"),
        stdout: expect.stringContaining("create paid"),
      });
      const { stdout } = await publication.catch((error: { stdout: string }) => error);
      expect(stdout.match(/validated price/g)).toHaveLength(1);
      expect(stdout).toContain("publishes pending schema, permission and migration changes");
      expect(stdout).toContain("Cancellation or failure does not roll back storage changes.");
      expect(stdout).toContain("Retry interrupted setup with the same bundle.");
    } finally {
      await cleanup();
    }
  },
  15000,
);

// @lat: [[cli#Storage authorization and preview]]
it("rejects push --preview even with --yes before importing configuration", async () => {
  const { cwd, run, cleanup } = await project();
  try {
    await writeFile(
      join(cwd, "billing.ts"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(cwd, "opened"))}, "");\n${config}`,
    );
    await expect(run("push", "--preview", "--yes")).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("--preview"),
    });
    expect(await readdir(cwd)).toEqual(["billing.ts"]);
  } finally {
    await cleanup();
  }
});

// @lat: [[cli#Storage authorization and preview]]
it("shows pending changes and reopens the same SQLite store after push", async () => {
  const { cwd, run, cleanup } = await project();
  try {
    await writeFile(join(cwd, "billing.ts"), config);
    await expect(run("push")).rejects.toMatchObject({ code: 1 });
    expect(await readdir(cwd)).toEqual(["billing.ts"]);
    expect((await run("push", "--yes")).stdout).toContain("create free");
    expect(await readdir(cwd)).toContain("store");
    expect((await run("push", "-y")).stdout).toContain("unchanged free");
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
    expect(JSON.parse(stdout)).toEqual({
      Node: process.version,
      Project: await realpath(cwd),
      Module: join(cwd, "billing.ts"),
      Configuration: "valid",
      Storage: "sqlite",
      "Provider schema": "compatible with Core",
      "Jazz generation": "package-managed",
      "Jazz connectivity": "unavailable (storage not opened)",
      "Pending migrations": "unavailable (inspect with Jazz tooling)",
      Plans: 1,
      Features: 0,
      "Catalog sync": "unavailable",
      "Stripe account": "unavailable (invalid response)",
      "Stripe mode": "unavailable (invalid response)",
      "Stripe webhooks": "unavailable (destination unverified)",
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
