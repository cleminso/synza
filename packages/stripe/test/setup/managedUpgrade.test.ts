import { execFile } from "node:child_process";
import { cp, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assert, describe, it } from "vitest";
import { createHostDirectory } from "../../../cli/test/host.fixture.ts";

const execute = promisify(execFile);
const managedDirectory = fileURLToPath(new URL("../../src/jazz/managed-app/", import.meta.url));
const jazzExecutable = fileURLToPath(
  new URL("../../node_modules/.bin/jazz-tools", import.meta.url),
);
const stripeModule = createRequire(new URL("../../src/index.ts", import.meta.url)).resolve(
  "stripe",
);
const sourceUrl = (relative: string) => JSON.stringify(new URL(relative, import.meta.url).href);

// @lat: [[setup#Integration configuration and lifecycle#Host-managed generation]]
// @lat: [[storage#Storage modes]]
// This is a synthetic additive successor to the shipped baseline, not a
// historical package upgrade or verification of billing-data conversion.
describe("populated managed SQLite schema migration", () => {
  it("preserves a Customer through a generated successor and another managed reopen", async () => {
    const directory = await createHostDirectory(["synza", "@synza/stripe", "jazz-tools", "effect"]);
    await writeFile(join(directory, "package.json"), JSON.stringify({ type: "module" }));
    for (const name of [
      "jazz.app.json",
      "jazz.permissions.json",
      "jazz.generated.ts",
      "migrations",
    ]) {
      await cp(join(managedDirectory, name), join(directory, name), { recursive: true });
    }
    const baselineApp = JSON.parse(await readFile(join(directory, "jazz.app.json"), "utf8"));
    const baselineSnapshots = await readdir(join(directory, "migrations/snapshots"));
    assert.lengthOf(baselineSnapshots, 1, "The fixture starts from the shipped baseline history.");
    const baselineSnapshot = await readFile(
      join(directory, "migrations/snapshots", baselineSnapshots[0]!),
      "utf8",
    );
    const runner = join(directory, "verify.ts");
    await writeFile(
      runner,
      `
      import assert from "node:assert/strict";
      import { Effect } from "effect";
      import { createSynza } from "synza";
      import { stripe } from "@synza/stripe";
      import { createJazz, sqlite } from "jazz-tools/backend";
      import Stripe from ${JSON.stringify(stripeModule)};
      const stage = process.argv[2];
      const requests = [];
      const plugin = stripe({
        apiKey: "sk_test_synthetic_upgrade",
        signingSecret: "whsec_synthetic_upgrade",
        stripeConfig: {
          maxNetworkRetries: 0,
          httpClient: Stripe.createFetchHttpClient(async (input) => {
            const path = new URL(String(input)).pathname;
            requests.push(path);
            assert.ok(path === "/v1/account" || path === "/v1/balance",
              "Migration verification must not send provider billing work.");
            return new Response(JSON.stringify(path === "/v1/account"
              ? { id: "acct_synthetic_upgrade" }
              : { livemode: false, available: [], pending: [] }),
              { headers: { "content-type": "application/json" } });
          }),
        },
      });
      if (stage !== "baseline") {
        const { app } = await import("./jazz.generated.ts");
        const { default: permissions } = await import("./jazz.permissions.json", {
          with: { type: "json" },
        });
        plugin.payment.loadApp = async () => ({
          app, permissions,
        });
      }
      const prepare = plugin.payment.prepare;
      plugin.payment.prepare = (context) => Effect.gen(function* () {
        const prepared = yield* prepare(context);
        if (stage !== "baseline") {
          // Prove managed startup selected and migrated the successor before any
          // later native verifier can publish it to the same store.
          const notes = yield* context.db.all(context.app.synthetic_upgrade_notes);
          assert.deepEqual(notes.map(({ text }) => text),
            stage === "successor" ? [] : ["retained additive write"]);
          if (stage === "successor") {
            yield* context.db.serializableTransaction((tx) =>
              tx.insert(context.app.synthetic_upgrade_notes, { text: "retained additive write" }));
          }
        }
        return prepared;
      });
      const path = ${JSON.stringify(join(directory, "store"))};
      const original = {
        id: "before-successor",
        name: "Retained Customer",
        email: "retained@example.com",
        metadata: { source: "baseline" },
      };
      const added = {
        id: "after-successor",
        name: "Added Customer",
        email: "added@example.com",
        metadata: { source: "successor" },
      };
      const billing = await createSynza({
        storage: { type: "sqlite", path }, plans: [], plugins: [plugin],
      });
      try {
        if (stage === "baseline") await billing.upsertCustomer(original);
        assert.deepEqual(await billing.getCustomer({ id: original.id }), {
          ...original, subscriptions: [], entitlements: [],
        });
        if (stage === "successor") await billing.upsertCustomer(added);
        if (stage !== "baseline") {
          assert.deepEqual(await billing.getCustomer({ id: added.id }), {
            ...added, subscriptions: [], entitlements: [],
          });
        }
      } finally {
        await billing.close();
      }
      // Inspect only after public managed disposal; never open the same SQLite
      // target through another Jazz instance while Synza is active.
      const artifacts = await plugin.payment.loadApp();
      const native = createJazz({ ...artifacts, store: sqlite({ path }) });
      try {
        await native.ready();
        const app = artifacts.app;
        const rows = await native.db.all(app.synza_customers.orderBy("customerId"));
        const notes = stage === "baseline" ? [] :
          (await native.db.all(app.synthetic_upgrade_notes)).map(({ text }) => text);
        assert.deepEqual(requests.toSorted(), ["/v1/account", "/v1/balance"]);
        console.log("RESULT:" + JSON.stringify({
          customers: rows.map(({ id, customerId, name, email, metadata }) =>
            ({ rowId: id, id: customerId, name, email, metadata })),
          notes,
        }));
      } finally {
        await native.close();
      }
    `,
    );
    const options = {
      cwd: directory,
      env: { ...process.env, JAZZ_APP_DIR: directory },
      timeout: 30_000,
    };
    const runStage = async (stage: string) => {
      const { stdout } = await execute(process.execPath, [runner, stage], options);
      const line = stdout.split("\n").find((value) => value.startsWith("RESULT:"));
      assert.isDefined(line, "The native process must finish all data assertions.");
      return JSON.parse(line!.slice("RESULT:".length));
    };
    const baseline = await runStage("baseline");
    assert.lengthOf(baseline.customers, 1);
    assert.deepStrictEqual(baseline.notes, []);

    await writeFile(
      join(directory, "schema.ts"),
      `
      import { schema as s } from "jazz-tools";
      import { billingTables } from ${sourceUrl("../../../synza/src/jazz/billing.schema.ts")};
      import { billingPermissions } from ${sourceUrl("../../../synza/src/jazz/billing.permissions.ts")};
      import { stripeTables } from ${sourceUrl("../../src/jazz/stripe.schema.ts")};
      import { stripePermissions } from ${sourceUrl("../../src/jazz/stripe.permissions.ts")};
      export const schema = s.defineSchema({
        ...billingTables,
        ...stripeTables,
        synthetic_upgrade_notes: s.table({ text: s.string() }, {}),
      });
      export const permissions = schema.definePermissions({
        ...billingPermissions,
        ...stripePermissions,
        synthetic_upgrade_notes: { read: false, insert: false, update: false, delete: false },
      });
    `,
    );
    await execute(
      jazzExecutable,
      ["migrations", "create", "--name", "synthetic-additive-successor"],
      options,
    );
    await execute(jazzExecutable, ["generate"], options);
    await execute(jazzExecutable, ["generate", "--check"], options);
    assert.strictEqual(
      await readFile(join(directory, "migrations/snapshots", baselineSnapshots[0]!), "utf8"),
      baselineSnapshot,
      "The successor must retain the original native snapshot.",
    );
    const successorApp = JSON.parse(await readFile(join(directory, "jazz.app.json"), "utf8"));
    assert.lengthOf(Object.keys(successorApp.history), 1);
    assert.lengthOf(successorApp.migrations, 1);
    assert.strictEqual(successorApp.migrations[0].from, Object.keys(successorApp.history)[0]);
    assert.deepStrictEqual(successorApp.migrations[0].createTables, ["synthetic_upgrade_notes"]);
    for (const [name, table] of Object.entries(baselineApp.tables)) {
      assert.deepStrictEqual(successorApp.tables[name], table);
    }
    const successor = await runStage("successor");
    assert.lengthOf(successor.customers, 2);
    assert.deepStrictEqual(
      successor.customers.find((customer: { id: string }) => customer.id === "before-successor"),
      baseline.customers[0],
      "Migration must preserve native row identity and the original Customer profile.",
    );
    assert.deepStrictEqual(successor.notes, ["retained additive write"]);
    assert.deepStrictEqual(await runStage("reopened"), successor);
  }, 120_000);
});
