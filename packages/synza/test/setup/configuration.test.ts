import { expect, expectTypeOf, it } from "@effect/vitest";
import { schema as s } from "jazz-tools";

import { createSynza, type SynzaOptions } from "synza";
import { feature, plan } from "synza/catalog";
import { resolveSynzaDefinition } from "synza/plugin";

const access = feature({ id: "access", kind: "boolean" });
const free = plan({ id: "free", includes: [access()] });
const table = s.table({ reference: s.string() });
const provider = { id: "payments", payment: true, tables: { payments: table } } as const;
const options = {
  plans: [free],
  plugins: [provider],
  storage: { type: "memory" },
} as const;

// @lat: [[billingApi#Return destinations]]
it("requires explicit approval for the frontend base", () => {
  expect(createSynza(options).options.approvedReturnOrigins).toEqual([]);
  const returnUrlBase = "https://shop.test/app";
  expect(() => createSynza({ ...options, returnUrlBase })).toThrow(/returnUrlBase/);
  expect(() =>
    createSynza({ ...options, returnUrlBase, approvedReturnOrigins: ["https://other.test"] }),
  ).toThrow(/returnUrlBase/);
  const approvedReturnOrigins = ["https://shop.test", "http://localhost:3000"];
  const billing = createSynza({ ...options, returnUrlBase, approvedReturnOrigins });
  expect(billing.options).toMatchObject({ returnUrlBase, approvedReturnOrigins });
  expect(() => resolveSynzaDefinition(billing.options)).not.toThrow();
});

// @lat: [[billingApi#Return destinations]]
it("rejects unsafe bases and URLs that are not origins", () => {
  for (const origin of [
    "http://shop.test",
    "https://shop.test/path",
    "https://user@shop.test",
    "/",
  ]) {
    expect(() => createSynza({ ...options, approvedReturnOrigins: [origin] })).toThrow(
      /approvedReturnOrigins/,
    );
  }
  const approvedReturnOrigins = ["https://shop.test"];
  for (const returnUrlBase of ["https://user@shop.test", "https://shop.test/\\bad", "/app"]) {
    expect(() => createSynza({ ...options, approvedReturnOrigins, returnUrlBase })).toThrow(
      /returnUrlBase/,
    );
  }
});

// @lat: [[runtime#Integration configuration and lifecycle#Plugin configuration]]
it("collects core, payment provider and non-payment plugin tables", () => {
  const audit = s.table({ event: s.string() });
  const billing = createSynza({
    ...options,
    plugins: [provider, { id: "audit", tables: { audit } }],
  });
  const { tables } = resolveSynzaDefinition(billing.options);
  expect(tables.synza_customer).toBeDefined();
  expect(tables.payments).toBe(table);
  expect(tables.audit).toBe(audit);
});

it("preserves catalog, plugin and storage literals", () => {
  const billing = createSynza(options);
  expectTypeOf(billing.options.plans[0].id).toEqualTypeOf<"free">();
  expectTypeOf(billing.options.plans[0].includes[0].id).toEqualTypeOf<"access">();
  expectTypeOf(billing.options.plugins[0].id).toEqualTypeOf<"payments">();
  expectTypeOf(billing.options.plugins[0].payment).toEqualTypeOf<true>();
  expectTypeOf(billing.options.storage.type).toEqualTypeOf<"memory">();
});

// @lat: [[catalog#Include Features in Plans]]
it("preserves metered Feature units and explicit configuration choices", () => {
  const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
  const billing = createSynza({
    ...options,
    plans: [plan({ id: "pro", includes: [credits({ limit: 10, reset: "month" })] })],
    currency: "eur",
    storage: { type: "sqlite", path: "./billing" },
  });
  const [inclusion] = billing.options.plans[0].includes;
  expectTypeOf(inclusion.unit).toEqualTypeOf<"credit">();
  expectTypeOf(billing.options.currency).toEqualTypeOf<"eur">();
  expectTypeOf(billing.options.storage.type).toEqualTypeOf<"sqlite">();
  expect(billing.options.storage.path).toBe("./billing");
});

// @lat: [[runtime#Integration configuration and lifecycle#Plugin configuration]]
it("requires exactly one payment provider even for Free Plans", () => {
  expect(() => createSynza({ ...options, plugins: [] })).toThrow(/one payment provider/);
  const second = { ...provider, id: "other", tables: {} };
  expect(() => createSynza({ ...options, plugins: [provider, second] })).toThrow(
    /one payment provider/,
  );
});

// @lat: [[runtime#Integration configuration and lifecycle#Plugin configuration]]
it("rejects duplicate plugins and table names before merging", () => {
  const add = (id: string, tables: s.SchemaTables) =>
    createSynza({ ...options, plugins: [provider, { id, tables }] });
  expect(() => add(provider.id, {})).toThrow(/Duplicate plugin/);
  expect(() => add("extra", { payments: table })).toThrow(/payments/);
  expect(() => add("extra", { synza_customer: table })).toThrow(/synza_customer/);
  expect(() => add("extra", { " ": table })).toThrow(/plugins/);
});

// @lat: [[catalog#Validate declarations]]
it("rejects duplicate Plans synchronously", () => {
  expect(() => createSynza({ ...options, plans: [free, free] })).toThrow(/Duplicate Plan/);
});

// @lat: [[catalog#Validate declarations]]
it("exposes only decoded Plan and inclusion fields", () => {
  let reads = 0;
  const declared = {
    get id() {
      return ++reads === 1 ? "free" : "invalid!";
    },
    label: "Free",
    includes: [{ ...access(), label: "Access" }],
  } as const;
  const billing = createSynza({ ...options, plans: [declared] });
  const [configured] = billing.options.plans;
  expect(configured.id).toBe("free");
  expect(configured).not.toHaveProperty("label");
  expect(configured.includes[0]).not.toHaveProperty("label");
  expectTypeOf(configured).not.toHaveProperty("label");
  expectTypeOf(configured.includes[0]).not.toHaveProperty("label");
});

// @lat: [[runtime#Integration configuration and lifecycle#Plugin configuration]]
it("applies defaults to omitted and undefined options", () => {
  const omitted = createSynza(options);
  expect(omitted.options).toMatchObject({ basePath: "/synza", currency: "usd" });
  expectTypeOf(omitted.options.currency).toEqualTypeOf<"usd">();
  const defaults = createSynza({ ...options, basePath: undefined, currency: undefined });
  expect(defaults.options).toMatchObject({ basePath: "/synza", currency: "usd" });
  expectTypeOf(defaults.options.basePath).toEqualTypeOf<string>();
  expectTypeOf(defaults.options.currency).toEqualTypeOf<"usd">();
  const configure = (currency: SynzaOptions["currency"]) => createSynza({ ...options, currency });
  expectTypeOf(configure(undefined).options.currency).toEqualTypeOf<"usd" | "eur">();
  expect(configure("eur").options.currency).toBe("eur");
});

// @lat: [[runtime#Integration configuration and lifecycle#Plugin configuration]]
it("removes trailing slashes but preserves the HTTP root", () => {
  expect(createSynza({ ...options, basePath: "/" }).options.basePath).toBe("/");
  expect(createSynza({ ...options, basePath: "/billing///" }).options.basePath).toBe("/billing");
});

// @lat: [[runtime#Integration configuration and lifecycle#Plugin configuration]]
it("rejects invalid HTTP roots", () => {
  const invalid = ["", "billing", "//host", "/a?b", "/a#b", "/%2f", "/a/.", "/../a", "/a\\b"];
  for (const basePath of invalid) {
    expect(() => createSynza({ ...options, basePath })).toThrow(/basePath/);
  }
});

const remote = { type: "remote", url: "https://core.example", appId: "billing" } as const;
const secret = "private-credential";

// @lat: [[runtime#Integration configuration and lifecycle#Store examples]]
it("rejects missing or invalid storage and conflicting Remote credentials", () => {
  for (const storage of [undefined, {}, { type: "unknown" }, { type: "sqlite" }, remote]) {
    expect(() => resolveSynzaDefinition({ ...options, storage })).toThrow(/storage/i);
  }
  const storage = { ...remote, secret, backendCredential: () => "token" };
  const resolve = () => resolveSynzaDefinition({ ...options, storage });
  expect(resolve).toThrow(/storage/i);
  expect(resolve).not.toThrow(secret);
});

// @lat: [[runtime#Integration configuration and lifecycle#Store examples]]
it("accepts either Remote credential without requesting a token", () => {
  let requests = 0;
  const backendCredential = () => {
    requests++;
    return "token";
  };
  createSynza({ ...options, storage: { ...remote, backendCredential } });
  createSynza({ ...options, storage: { ...remote, secret } });
  expect(requests).toBe(0);
});
