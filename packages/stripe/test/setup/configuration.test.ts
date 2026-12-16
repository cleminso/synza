import { expect, expectTypeOf, it } from "@effect/vitest";

import { stripe } from "@synza/stripe";
import { createSynza } from "synza";
import type { SynzaOptions } from "synza";
import { feature, plan } from "synza/catalog";

import { resolveOptions } from "../../../synza/src/setup/options.ts";
import { stripeClient } from "../customer/client.ts";

const access = feature({ id: "access", kind: "boolean" });
const free = plan({ id: "free", includes: [access()] });
const options = {
  plans: [free],
  provider: stripe({
    client: stripeClient(() => {
      throw new Error("Unexpected Stripe request");
    }),
    webhookSecret: "whsec_test",
    account: "acct_test",
    livemode: false,
  }),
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
  expect(() => resolveOptions(billing.options)).not.toThrow();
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

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
it("retains declared identifiers and storage without opening Jazz", () => {
  const billing = createSynza(options);
  expectTypeOf(billing.options.plans[0].id).toEqualTypeOf<"free">();
  expectTypeOf(billing.options.plans[0].includes[0].id).toEqualTypeOf<"access">();
  expectTypeOf(billing.options.storage.type).toEqualTypeOf<"memory">();
  // @lat: [[catalog#Register Plans]]
  type PlanId = Parameters<typeof billing.subscribe>[0]["planId"];
  type FeatureId = Parameters<typeof billing.check>[0]["featureId"];
  expectTypeOf<Extract<PlanId, "free">>().toEqualTypeOf<"free">();
  expectTypeOf<Extract<FeatureId, "access">>().toEqualTypeOf<"access">();
  expectTypeOf<string>().toExtend<PlanId>();
  expectTypeOf<string>().toExtend<FeatureId>();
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

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
it("rejects unusable webhook settings without leaking the secret", () => {
  const configure = () =>
    createSynza({
      ...options,
      provider: stripe({
        client: stripeClient(() => {
          throw new Error("Unexpected request");
        }),
        account: " ",
        webhookSecret: "whsec_test",
        livemode: false,
      }),
    });
  expect(configure).toThrow(/stripe.account/);
  expect(configure).not.toThrow("whsec_test");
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

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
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

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
it("removes trailing slashes but preserves the HTTP root", () => {
  expect(createSynza({ ...options, basePath: "/" }).options.basePath).toBe("/");
  expect(createSynza({ ...options, basePath: "/billing///" }).options.basePath).toBe("/billing");
});

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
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
    expect(() => resolveOptions({ ...options, storage })).toThrow(/storage/i);
  }
  const storage = { ...remote, secret, backendCredential: () => "token" };
  const resolve = () => resolveOptions({ ...options, storage });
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
