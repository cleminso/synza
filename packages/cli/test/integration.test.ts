import { execFile } from "node:child_process";
import { readFile, stat, writeFile } from "node:fs/promises";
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
  it("generates without startup, preserves host artifacts, then starts a process-lifetime Promise instance", async () => {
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
      join(directory, "billing.ts"),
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
        export const billing = {
          plans: [free],
          returnUrlBase: "https://app.example", approvedReturnOrigins: ["https://app.example"],
          plugins: [stripe({ apiKey: "sk_test_host", signingSecret: "whsec_host",
            stripeConfig: { httpClient, maxNetworkRetries: 0 } })],
        };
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
    const result = await execute(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { billing as configuration, httpClient, requests } from "./billing.ts";
        import { createSynza } from "synza";
        import { publishCatalog } from "@synza/stripe";
        import Stripe from ${JSON.stringify(stripeModule)};
        import { free } from "./product.ts";
        import { jazz } from "./jazz.ts";
        import { app } from "./jazz.generated.ts";
        const billing = await createSynza({ ...configuration, storage: jazz, app });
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
        }, (_key, value) => typeof value === "bigint" ? value.toString() : value));
        process.exit(0);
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
        subscriptions: [{
          planId: "free",
          phase: "assigned",
          scheduledFor: null,
          billingStatus: null,
          currentPeriodStart: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: null,
        }],
        entitlements: [{ featureId: "messages", kind: "metered", limit: "5", remaining: "3" }],
      },
      listed: { ids: ["configured-host"], total: 1, hasMore: false },
      invoices: { data: [], total: 0, hasMore: false, limit: 50, offset: 0 },
      methods: { data: [], total: 0, hasMore: false, limit: 50, offset: 0 },
      notes: [],
      requests: ["/v1/account", "/v1/balance"],
    });
  }, 90_000);
});
