import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { schema as s } from "jazz-tools";
import { createJiti } from "jiti";
import { expect, it } from "vitest";

import { stripeTables } from "@synza/stripe/schema";
import { billingTables } from "synza/schema";

import { renderBillingSchemas } from "#schema.ts";

import { createHostDirectory } from "./host.fixture.ts";

// @lat: [[setup#Integration configuration and lifecycle#Package-integration interfaces]]
it("loads both package alias graphs and lazy managed assets through Jiti", async () => {
  const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false });
  const loaded = (await jiti.evalModule(
    `import { feature, plan, SynzaError } from "synza";
     import { validateCatalog, SynzaError as EffectSynzaError } from "synza/effect";
     import { stripe } from "@synza/stripe";
     validateCatalog([plan({
       id: "free", includes: [feature({ id: "access", kind: "boolean" })()]
     })]);
     export const sameError = SynzaError === EffectSynzaError;
     export const managed = await stripe({
       apiKey: "sk_test_imports", signingSecret: "whsec_imports"
     }).payment.loadApp();`,
    {
      filename: fileURLToPath(new URL("./packageImports.fixture.ts", import.meta.url)),
      async: true,
    },
  )) as {
    sameError: boolean;
    managed: { app: Record<string, unknown>; permissions: Record<string, unknown> };
  };
  expect(loaded.sameError).toBe(true);
  expect(loaded.managed.app.synza_customers).toBeDefined();
  expect(loaded.managed.app.synza_stripe_customer).toBeDefined();
  const permissions = JSON.parse(
    await readFile(
      new URL("../../stripe/src/jazz/managed-app/jazz.permissions.json", import.meta.url),
      "utf8",
    ),
  );
  expect(loaded.managed.permissions).toEqual(permissions);
});

// @lat: [[setup#Integration configuration and lifecycle#Host-managed generation]]
it("prints readable builder calls with bare identifiers and quoted special keys", () => {
  const source = renderBillingSchemas({
    extension_state: s.table(
      {
        customerId: s.uuid(),
        "display-name": s.string(),
      },
      { customer: s.rel("synza_customers", "customerId") },
    ),
    "extension-empty": s.table({}),
  });
  expect(source).toContain(`export const tables = {
  extension_state: s.table(
    {
      customerId: s.uuid(),
      "display-name": s.string(),
    },
    {
      customer: s.rel("synza_customers", "customerId"),
    },
  ),
  "extension-empty": s.table(
    {},
    {},
  ),
};`);
  expect(source).toContain(
    "  extension_state: { read: false, insert: false, update: false, delete: false },",
  );
  expect(source).toContain(
    '  "extension-empty": { read: false, insert: false, update: false, delete: false },',
  );
});

// @lat: [[setup#Integration configuration and lifecycle#Host-managed generation]]
it("generates native billing definitions and denies every direct client operation in one module", async () => {
  const directory = await createHostDirectory(["jazz-tools"]);
  const definitions = {
    ...billingTables,
    ...stripeTables,
    extension_state: s
      .table({
        customerId: s.uuid().references("synza_customers"),
        label: s.string().default('a "quoted" label'),
        ["__proto__"]: s.json().default({
          ["__proto__"]: { safe: true },
          "display-name": "unchanged",
          café: "unicode",
          $value: -0,
        }),
      })
      .indexOnly(["customerId"])
      .branchBy("customerId")
      .history("latest"),
    "special-table": s.table({ "special-column": s.string() }),
  };
  const tableNames = Object.keys(definitions);
  const source = renderBillingSchemas(definitions);
  const output = join(directory, "billingSchemas.ts");
  await writeFile(output, source);
  const generated = await createJiti(import.meta.url, { moduleCache: false }).import<{
    tables: Record<string, s.Table>;
    permissions: Record<string, { read: false; insert: false; update: false; delete: false }>;
  }>(output);
  expect(Object.keys(generated.tables)).toEqual(tableNames);
  for (const [name, expected] of Object.entries(definitions)) {
    const actual = generated.tables[name]!;
    expect(
      Object.fromEntries(
        Object.entries(actual.columns).map(([key, column]) => {
          if (!("_build" in column)) throw new Error(`Unexpected computed column: ${name}.${key}`);
          return [key, column._build(key)];
        }),
      ),
    ).toEqual(
      Object.fromEntries(
        Object.entries(expected.columns).map(([key, column]) => [key, column._build(key)]),
      ),
    );
    expect(actual.relations).toEqual(expected.relations);
    expect(actual.indexedColumns).toEqual(expected.indexedColumns);
    expect(actual.compositeIndexes).toEqual(expected.compositeIndexes);
    expect(actual.branchColumns).toEqual(expected.branchColumns);
    expect(actual.historyRetention).toEqual(expected.historyRetention);
  }
  expect(generated.permissions).toEqual(
    Object.fromEntries(
      tableNames.map((name) => [
        name,
        { read: false, insert: false, update: false, delete: false },
      ]),
    ),
  );
  expect(() =>
    s.defineSchema(generated.tables).definePermissions(generated.permissions),
  ).not.toThrow();
  expect(source).not.toMatch(/from ["'](?:synza|@synza\/stripe)/);
  expect(source).toContain('from "jazz-tools"');
  expect(source).toContain("s.table(");
  expect(source).toContain("ownedMetadataKeys: s.array(s.string()).default([])");
  expect(source).toContain("pendingSuccessUrl: s.string().optional()");
  expect(source).toContain("pendingProrationSecond: s.int().optional()");
  expect(source).toContain("pendingSourcePhase: s.json().optional()");
  expect(source).toContain("releasedSubscriptionId: s.string().optional()");
  expect(source).not.toContain("pendingAction:");
  expect(source).not.toContain("work: s.json(");
  expect(source).toContain(`      ["__proto__"]: s.json().default({
        ["__proto__"]: {
          safe: true,
        },
        "display-name": "unchanged",
        café: "unicode",
        $value: -0,
      }),`);
  const defaultColumn = generated.tables.extension_state!.columns.__proto__!;
  if (!("_build" in defaultColumn)) throw new Error("Unexpected computed column");
  const defaultValue = defaultColumn._build("__proto__").default as Record<string, unknown>;
  expect(Object.hasOwn(defaultValue, "__proto__")).toBe(true);
  expect(Object.getPrototypeOf(defaultValue)).toBe(Object.prototype);
  await promisify(execFile)(
    fileURLToPath(new URL("../../../node_modules/.bin/tsrs", import.meta.url)),
    [
      "--noEmit",
      "--strict",
      "--skipLibCheck",
      "--target",
      "ES2022",
      "--module",
      "ESNext",
      "--moduleResolution",
      "Bundler",
      output,
    ],
    { cwd: directory },
  ).catch((cause: { stdout: string; stderr: string }) => {
    throw new Error(`${cause.stdout}\n${cause.stderr}`);
  });
});

it("preserves an own __proto__ table and its deny permissions when rendering", async () => {
  // Jazz reserves this table name at schema composition. Rendering must not turn it into a prototype.
  const definitions = { ["__proto__"]: s.table({ value: s.string() }) };
  const output = join(await createHostDirectory(["jazz-tools"]), "billingSchemas.ts");
  await writeFile(output, renderBillingSchemas(definitions));
  const generated = await createJiti(import.meta.url, { moduleCache: false }).import<{
    tables: Record<string, s.Table>;
    permissions: Record<string, { read: false; insert: false; update: false; delete: false }>;
  }>(output);
  expect(Object.keys(generated.tables)).toEqual(["__proto__"]);
  expect(Object.getPrototypeOf(generated.tables)).toBe(Object.prototype);
  expect(generated.permissions).toEqual({
    ["__proto__"]: { read: false, insert: false, update: false, delete: false },
  });
  expect(Object.getPrototypeOf(generated.permissions)).toBe(Object.prototype);
});

it.each([
  s.string().transform("privateTransform", s.string()),
  s.array(s.int()),
  s.int().merge("counter"),
  s.computed(s.string(), []),
  s.json().default({ invalid: Number.NaN }),
])("rejects unsupported declarations instead of changing their meaning", (column) => {
  expect(() => renderBillingSchemas({ extension: s.table({ value: column }) })).toThrow(
    /unsupported billing definition: extension.value/,
  );
});
