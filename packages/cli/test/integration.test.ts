import { execFile } from "node:child_process";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { assert, beforeAll, describe, expect, it } from "vitest";

import { createHostDirectory } from "./host.fixture.ts";

const execute = promisify(execFile);
const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
const executable = join(packageDirectory, "dist/index.mjs");
const jazzExecutable = join(packageDirectory, "node_modules/.bin/jazz-tools");
const stripeModule = createRequire(new URL("../../stripe/src/index.ts", import.meta.url)).resolve(
  "stripe",
);

beforeAll(async () => {
  await execute("pnpm", ["--filter", "@synza/cli", "build"], {
    cwd: resolve(packageDirectory, "../.."),
    timeout: 60_000,
  });
}, 60_000);

// @lat: [[setup#Integration configuration and lifecycle#Host-managed generation]]
// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
describe("configured instance to generated host app", () => {
  it("checks the selected project's source freshness without writing generated files", async () => {
    const host = await createHostDirectory(["jazz-tools"]);
    const project = await createHostDirectory(["jazz-tools"]);
    for (const directory of [host, project]) {
      await writeFile(join(directory, "package.json"), JSON.stringify({ type: "module" }));
    }
    const schema = `
      import { schema as s } from "jazz-tools";
      export const schema = s.defineSchema({ notes: s.table({ text: s.string() }) });
      export const permissions = schema.definePermissions({
        notes: { read: false, insert: false, update: false, delete: false },
      });
    `;
    await writeFile(join(host, "schema.ts"), schema);
    await writeFile(join(project, "schema.ts"), schema);
    const options = { cwd: host, env: { ...process.env, JAZZ_APP_DIR: host }, timeout: 30_000 };
    await execute(jazzExecutable, ["generate", "--schema-dir", host], options);
    await execute(jazzExecutable, ["generate", "--schema-dir", project], options);
    const files = ["jazz.app.json", "jazz.permissions.json", "jazz.generated.ts"];
    const snapshot = () => Promise.all(files.map((file) => readFile(join(project, file), "utf8")));
    const before = await snapshot();
    const check = () =>
      execute(jazzExecutable, ["generate", "--check", "--schema-dir", project], options);
    await check();
    await writeFile(join(project, "schema.ts"), schema.replace("read: false", "read: true"));
    await expect(check()).rejects.toThrow(/out of date/);
    assert.deepStrictEqual(await snapshot(), before);
    await writeFile(join(project, "schema.ts"), schema);
    await rm(join(project, "jazz.generated.ts"));
    await expect(check()).rejects.toThrow(/no jazz.generated.ts/);
    await expect(stat(join(project, "jazz.generated.ts"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    assert.deepStrictEqual(
      await Promise.all(files.slice(0, 2).map((file) => readFile(join(project, file), "utf8"))),
      before.slice(0, 2),
    );
  }, 60_000);

  it("generates from shared options without startup, then imports the host server instance into a route", async () => {
    const directory = await createHostDirectory(["synza", "@synza/stripe", "jazz-tools", "effect"]);
    const env = { ...process.env, JAZZ_APP_DIR: directory };
    await writeFile(join(directory, "package.json"), JSON.stringify({ type: "module" }));
    const hostSchema = `
        import { schema as s } from "jazz-tools";
        export const schema = s.defineSchema({
          host_notes: s.table({ text: s.string() }),
        });
        export const permissions = schema.definePermissions({
          host_notes: { read: false, insert: false, update: false, delete: false },
        });
      `;
    await writeFile(join(directory, "schema.ts"), hostSchema);
    await execute(jazzExecutable, ["generate"], { cwd: directory, env, timeout: 30_000 });
    const originalApp = await readFile(join(directory, "jazz.app.json"), "utf8");
    await writeFile(
      join(directory, "jazz.ts"),
      `
        import { createJazz, memory } from "jazz-tools/backend";
        import { app } from "./jazz.generated.ts";
        import permissions from "./jazz.permissions.json" with { type: "json" };
        export const jazz = createJazz({ app, permissions, store: memory() });
      `,
    );
    await writeFile(
      join(directory, "product.ts"),
      `
        import { feature, plan } from "synza";
        const messages = feature({ id: "messages", kind: "metered", unit: "message" });
        export const free = plan({
          id: "free", group: "main", isDefault: true,
          includes: [messages({ limit: 5, reset: "month" })],
        });
      `,
    );
    await writeFile(
      join(directory, "billingOptions.ts"),
      `
        import { stripe } from "@synza/stripe";
        import Stripe from ${JSON.stringify(stripeModule)};
        import { free } from "./product.ts";
        export const requests = [];
        export const httpClient = Stripe.createFetchHttpClient(async (input) => {
          if (!process.env.SYNZA_TEST_ALLOW_PROVIDER) throw new Error("Provider work during generation");
          const path = new URL(String(input)).pathname;
          requests.push(path);
          return new Response(JSON.stringify(
            path === "/v1/account" ? { id: "acct_generated_host" } :
            path === "/v1/balance" ? { livemode: false, available: [], pending: [] } :
            { error: { message: "unexpected request" } }
          ), { headers: { "content-type": "application/json" } });
        });
        export const billingOptions = {
          plans: [free],
          returnUrlBase: "https://app.example", approvedReturnOrigins: ["https://app.example"],
          plugins: [stripe({ apiKey: "sk_test_host", signingSecret: "whsec_host",
            stripeConfig: { httpClient, maxNetworkRetries: 0 } })],
        };
        export async function publicationTarget() {
          const [{ app }, { default: permissions }, { sqlite }] = await Promise.all([
            import("./jazz.generated.ts"),
            import("./jazz.permissions.json", { with: { type: "json" } }),
            import("jazz-tools/backend"),
          ]);
          return {
            app, permissions,
            store: sqlite({ path: ${JSON.stringify(join(directory, "publication"))}, blobs: "sqlite" }),
          };
        }
      `,
    );
    const serverSource = `
      import { createSynza } from "synza";
      import { billingOptions } from "./billingOptions.ts";
      import { jazz } from "./jazz.ts";
      import { app } from "./jazz.generated.ts";
      export let shutdown;
      export const billing = await createSynza({
        ...billingOptions, storage: jazz, app,
        onShutdown: (cleanup) => { shutdown = cleanup; },
      });
    `;
    await writeFile(join(directory, "billing.ts"), serverSource);
    await writeFile(
      join(directory, "route.ts"),
      `
      import { billing } from "./billing.ts";
      export const GET = (request: Request) => billing.handler(request);
    `,
    );
    await expect(stat(join(directory, "billingSchemas.ts"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await execute(process.execPath, [executable, "generate"], {
      cwd: directory,
      env,
      timeout: 30_000,
    });
    const fragment = await readFile(join(directory, "billingSchemas.ts"), "utf8");
    assert.include(fragment, "export const tables");
    assert.include(fragment, "export const permissions");
    assert.include(fragment, "read: false, insert: false, update: false, delete: false");
    assert.strictEqual(await readFile(join(directory, "schema.ts"), "utf8"), hostSchema);
    assert.strictEqual(await readFile(join(directory, "jazz.app.json"), "utf8"), originalApp);
    assert.strictEqual(await readFile(join(directory, "billing.ts"), "utf8"), serverSource);
    const unchanged = await execute(process.execPath, [executable, "generate"], {
      cwd: directory,
      env,
      timeout: 30_000,
    });
    assert.include(unchanged.stdout, "unchanged");

    // The host, not Synza, adds the fragment and migrates its complete app.
    await writeFile(
      join(directory, "schema.ts"),
      `
        import { schema as s } from "jazz-tools";
        import { tables, permissions as billingPermissions } from "./billingSchemas.ts";
        export const schema = s.defineSchema({
          ...tables, host_notes: s.table({ text: s.string() }),
        });
        export const permissions = schema.definePermissions({
          ...billingPermissions,
          host_notes: { read: false, insert: false, update: false, delete: false },
        });
      `,
    );
    await execute(jazzExecutable, ["migrations", "create", "--name", "billing"], {
      cwd: directory,
      env,
      timeout: 30_000,
    });
    await execute(jazzExecutable, ["generate"], { cwd: directory, env, timeout: 30_000 });
    await execute(jazzExecutable, ["generate", "--check"], {
      cwd: directory,
      env,
      timeout: 30_000,
    });
    // The CLI opens the complete host app, not billing.ts or its processor.
    // The provider double rejects every call here; Free publication needs none.
    const preview = await execute(process.execPath, [executable, "publish", "--dry-run"], {
      cwd: directory,
      env,
      timeout: 30_000,
    });
    assert.match(preview.stdout, /free.*createVersion.*incomplete/);
    const publication = await execute(process.execPath, [executable, "publish", "--yes"], {
      cwd: directory,
      env,
      timeout: 30_000,
    });
    assert.include(publication.stdout, "Published: free v1");
    const publishedPreview = await execute(process.execPath, [executable, "publish", "--dry-run"], {
      cwd: directory,
      env,
      timeout: 30_000,
    });
    assert.match(publishedPreview.stdout, /free.*keep.*ready/);
    const result = await execute(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { httpClient, requests } from "./billingOptions.ts";
        import { billing, shutdown } from "./billing.ts";
        import { GET } from "./route.ts";
        import { publishCatalog } from "@synza/stripe";
        import Stripe from ${JSON.stringify(stripeModule)};
        import { free } from "./product.ts";
        import { jazz } from "./jazz.ts";
        import { app } from "./jazz.generated.ts";
        try {
        const beforePlans = (await jazz.db.all(app.synza_products)).length;
        await publishCatalog({
          jazz, app, plans: [free],
          stripe: new Stripe("sk_test_publication", { httpClient, maxNetworkRetries: 0 }),
        });
        const customer = await billing.upsertCustomer({ id: "configured-host" });
        const check = await billing.check({ customerId: customer.id, featureId: "messages" });
        const input = { customerId: customer.id, featureId: "messages",
          attemptId: "configured-report", amount: 2 };
        const report = await billing.report(input);
        const replay = await billing.report(input);
        await billing.upsertCustomer({ id: customer.id });
        const selection = await billing.subscribe({
          customerId: customer.id, planId: "free", requestKey: "configured-selection",
          successUrl: "/success", cancelUrl: "/cancel",
        });
         const remaining = await billing.check({ customerId: customer.id, featureId: "messages" });
         const summary = await billing.getCustomer({ id: customer.id });
         const listed = await billing.listCustomers({ planIds: ["free"] });
         const invoices = await billing.listInvoices({ customerId: customer.id });
         const methods = await billing.listPaymentMethods({ customerId: customer.id });
        const rows = await jazz.db.all(app.synza_customers);
        const plans = await jazz.db.all(app.synza_products);
        const receipts = await jazz.db.all(app.synza_report_receipts);
         const notes = await jazz.db.all(app.host_notes);
         const response = await GET(new Request("https://app.example/synza/api/subscribe"));
        console.log("RESULT:" + JSON.stringify({
          customer, customers: rows.map(row => row.customerId), beforePlans, plans: plans.length,
          check, report, replay, remaining, receipts: receipts.length,
           selection: { status: selection.status, paymentUrl: selection.paymentUrl },
           summary: {
             id: summary.id,
             subscriptions: summary.subscriptions,
             entitlements: summary.entitlements.map(({ featureId, kind, limit, remaining }) =>
               ({ featureId, kind, limit, remaining })),
           },
           listed: { ids: listed.data.map(row => row.id), total: listed.total, hasMore: listed.hasMore },
           invoices, methods,
           notes, requests: requests.toSorted(),
           route: {
             status: response.status, allow: response.headers.get("allow"),
             code: (await response.json()).code,
           },
        }, (_key, value) => typeof value === "bigint" ? value.toString() : value));
        } finally {
          await shutdown();
          await jazz.close();
        }
      `,
      ],
      {
        cwd: directory,
        env: { ...env, SYNZA_TEST_ALLOW_PROVIDER: "1" },
        timeout: 30_000,
      },
    );
    const line = result.stdout.split("\n").find((value) => value.startsWith("RESULT:"));
    assert.isDefined(line);
    assert.deepStrictEqual(JSON.parse(line!.slice("RESULT:".length)), {
      customer: { id: "configured-host" },
      customers: ["configured-host"],
      beforePlans: 0,
      plans: 1,
      check: { allowed: true, balance: { remaining: "5" } },
      report: { success: true, consumed: "2" },
      replay: { success: true, consumed: "2" },
      remaining: { allowed: true, balance: { remaining: "3" } },
      receipts: 1,
      selection: { status: "accepted", paymentUrl: null },
      summary: {
        id: "configured-host",
        subscriptions: [
          {
            planId: "free",
            phase: "assigned",
            scheduledFor: null,
            billingStatus: null,
            currentPeriodStart: null,
            currentPeriodEnd: null,
            cancelAtPeriodEnd: null,
          },
        ],
        entitlements: [{ featureId: "messages", kind: "metered", limit: "5", remaining: "3" }],
      },
      listed: { ids: ["configured-host"], total: 1, hasMore: false },
      invoices: { data: [], total: 0, hasMore: false, limit: 50, offset: 0 },
      methods: { data: [], total: 0, hasMore: false, limit: 50, offset: 0 },
      notes: [],
      requests: ["/v1/account", "/v1/balance"],
      route: { status: 405, allow: "POST", code: "METHOD_NOT_ALLOWED" },
    });
  }, 90_000);
});
