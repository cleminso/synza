import { assert, expect, expectTypeOf, it } from "@effect/vitest";
import { Effect, Exit, Result, Schema } from "effect";
import type { Scope } from "effect";

import { stripe } from "@synza/stripe";
import type { StripeAuthenticationAction } from "@synza/stripe";
import { createSynza, feature, plan } from "synza";
import type { SynzaOptions } from "synza";
import { createSynzaClient } from "synza/client";
import { createSynza as createScopedSynza } from "synza/effect";

import { resolveOptions } from "../../../synza/src/setup/options.ts";
import { stripeClient } from "../customer/client.ts";

const access = feature({ id: "access", kind: "boolean" });
const free = plan({ id: "free", includes: [access()] });
const options = {
  plans: [free],
  provider: stripe({
    secretKey: "sk_test_local",
    webhookSecret: "whsec_test",
    account: "acct_test",
    livemode: false,
  }),
  storage: { type: "memory" },
} as const;

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
it.effect("shares one Effect export with the CLI and typed client before acquisition", () =>
  Effect.gen(function* () {
    const billing = createScopedSynza({ ...options, basePath: "/billing/" });
    expectTypeOf<Effect.Services<typeof billing>>().toEqualTypeOf<Scope.Scope>();
    assert.strictEqual(billing.options.basePath, "/billing/");
    assert.isFalse(Object.keys(billing).includes("options"));
    assert.isFalse(Reflect.set(billing, "options", options));
    const client = createSynzaClient<typeof billing>();
    expectTypeOf(client.subscribe).parameter(0).toHaveProperty("planId").toEqualTypeOf<"free">();
    const instance = yield* billing;
    assert.strictEqual(instance.options.basePath, "/billing");
  }),
);

// @lat: [[stripe#Catalog publication]]
it.each([
  ["month", 36],
  ["year", 3],
] as const)("Stripe checks the %s cycle limit during configuration", (interval, max) => {
  const offer = (intervalCount: number) =>
    plan({ id: "pro", prices: [{ amount: 1, interval, intervalCount }] });
  expect(() => resolveOptions({ ...options, plans: [offer(max)] })).not.toThrow();
  const longer = offer(max + 1);
  expect(() => resolveOptions({ ...options, plans: [longer] })).toThrow(/intervalCount/);
});

// @lat: [[billingApi#Return destinations]]
it("requires explicit approval for the frontend base", () => {
  expect(createSynza(options).options.trustedReturnOrigins).toEqual([]);
  const returnUrlBase = "https://shop.test/app";
  expect(() => createSynza({ ...options, returnUrlBase })).toThrow(/returnUrlBase/);
  expect(() =>
    createSynza({ ...options, returnUrlBase, trustedReturnOrigins: ["https://other.test"] }),
  ).toThrow(/returnUrlBase/);
  const trustedReturnOrigins = ["https://shop.test", "http://localhost:3000"];
  const billing = createSynza({ ...options, returnUrlBase, trustedReturnOrigins });
  expect(billing.options).toMatchObject({ returnUrlBase, trustedReturnOrigins });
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
    expect(() => createSynza({ ...options, trustedReturnOrigins: [origin] })).toThrow(
      /trustedReturnOrigins/,
    );
  }
  const trustedReturnOrigins = ["https://shop.test"];
  for (const returnUrlBase of ["https://user@shop.test", "https://shop.test/\\bad", "/app"]) {
    expect(() => createSynza({ ...options, trustedReturnOrigins, returnUrlBase })).toThrow(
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
  type PlanId = Parameters<typeof billing.purchase>[0]["planId"];
  type FeatureId = Parameters<typeof billing.check>[0]["featureId"];
  expectTypeOf<Extract<PlanId, "free">>().toEqualTypeOf<"free">();
  expectTypeOf<Extract<FeatureId, "access">>().toEqualTypeOf<"access">();
  expectTypeOf<string>().toExtend<PlanId>();
  expectTypeOf<string>().toExtend<FeatureId>();
  type Result = Awaited<ReturnType<typeof billing.purchase>>;
  type Action = Extract<Result, { requiredAction: unknown }>["requiredAction"];
  expectTypeOf<Action>().toEqualTypeOf<StripeAuthenticationAction>();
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
it("rejects unusable webhook settings without leaking credentials", () => {
  const configure = () =>
    createSynza({
      ...options,
      provider: stripe({
        secretKey: "sk_test_local",
        account: " ",
        webhookSecret: "whsec_test",
        livemode: false,
      }),
    });
  expect(configure).toThrow(/stripe.account/);
  expect(configure).not.toThrow("sk_test_local");
  expect(configure).not.toThrow("whsec_test");
});

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
it("requires a nonblank secret key and rejects a supplied Stripe client", () => {
  const settings = { account: "acct_test", webhookSecret: "whsec_test", livemode: false };
  expect(() => stripe({ ...settings, secretKey: " " })).toThrow(/stripe.secretKey/);
  const client = stripeClient(() => assert.fail("Unexpected request"));
  const legacy = { ...settings, client };
  // @ts-expect-error A Stripe client cannot replace the secret key.
  expect(() => stripe(legacy)).toThrow(/Invalid Stripe configuration/);
  expect(() => stripe({ ...legacy, secretKey: "sk_test_local" })).toThrow(/stripe.client/);
});

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
it("requires a provider even for Free Plans", () => {
  expect(() => resolveOptions({ plans: [free], storage: options.storage })).toThrow(/provider/);
});

function conflictingPlans() {
  const credit = feature({ id: "credits", kind: "metered", unit: "credit" });
  const token = feature({ id: "credits", kind: "metered", unit: "token" });
  return [
    plan({ id: "first", includes: [credit({ limit: 1, reset: "day" })] }),
    plan({ id: "other", includes: [token({ limit: 1, reset: "day" })] }),
  ];
}

// @lat: [[catalog#Validate declarations]]
it("rejects duplicate Plans and conflicting Features at setup", () => {
  expect(() => createSynza({ ...options, plans: [free, free] })).toThrow(/Duplicate Plan: free/);
  expect(() => createSynza({ ...options, plans: conflictingPlans() })).toThrow(
    expect.objectContaining({
      _tag: "FeatureConflict",
      planId: "other",
      featureId: "credits",
      field: "unit",
      retainedValue: "credit",
      message: expect.stringMatching(/other.*credits.*unit.*credit/),
    }),
  );
});

// @lat: [[catalog#Choose default Plans]]
it("rejects invalid Free and paid policies before loading storage", () => {
  const first = { ...free, group: "base" };
  const paid = plan({ id: "paid", group: "base", prices: [{ amount: 1 }] });
  let loaded = false;
  const storage = {
    type: "host",
    load: () => {
      loaded = true;
      throw new Error("Unexpected storage access");
    },
  } as const;
  expect(() =>
    createSynza({ ...options, storage, plans: [first, { ...first, id: "other" }] }),
  ).toThrow(/Free Plan.*base.*free.*other/);
  expect(() => createSynza({ ...options, storage, plans: [{ ...paid, default: true }] })).toThrow(
    /paid.*Free Plan/,
  );
  expect(loaded).toBe(false);
});

// @lat: [[boundaries#Failures and diagnostics]]
it.effect("preserves declaration defects at setup", () =>
  Effect.gen(function* () {
    const schemaDefect = yield* Effect.flip(Schema.decodeUnknownEffect(Schema.String)(42));
    for (const defect of [new TypeError("broken declaration"), schemaDefect]) {
      const broken = {
        ...free,
        get id(): string {
          throw defect;
        },
      };
      const exit = yield* Effect.exit(
        Effect.sync(() => createSynza({ ...options, plans: [broken] })),
      );
      assert.strictEqual(Result.getOrThrow(Exit.findDefect(exit)), defect);
      const scoped = yield* Effect.exit(createScopedSynza({ ...options, plans: [broken] }));
      assert.strictEqual(Result.getOrThrow(Exit.findDefect(scoped)), defect);
    }
  }),
);

// @lat: [[boundaries#Failures and diagnostics]]
it.effect("reports invalid configuration, catalog and provider terms as input failures", () =>
  Effect.gen(function* () {
    const long = plan({ id: "pro", prices: [{ amount: 1, interval: "year", intervalCount: 4 }] });
    for (const input of [
      { ...options, basePath: "invalid" },
      { ...options, plans: [free, free] },
      { ...options, plans: conflictingPlans() },
      { ...options, plans: [long] },
    ]) {
      const error = yield* Effect.flip(createScopedSynza(input));
      assert.strictEqual(error.code, "INVALID_INPUT");
    }
  }),
);

// @lat: [[catalog#Validate declarations]]
it("protects validated terms from changes through host input and billing options", () => {
  const declared = plan({ id: "pack", includes: [access()], prices: [{ amount: 1 }] });
  const billing = createSynza({ ...options, plans: [declared] });
  const { plans } = billing.options;
  const [pack] = plans;
  expect(Reflect.set(declared, "id", "changed")).toBe(true);
  expect(pack.id).toBe("pack");
  expect(Reflect.set(billing.options, "plans", [])).toBe(false);
  expect(Reflect.set(plans, 0, free)).toBe(false);
  expect(Reflect.set(pack, "id", "changed")).toBe(false);
  expect(Reflect.set(pack.includes, "length", 0)).toBe(false);
  expect(Reflect.set(pack.includes[0], "id", "other")).toBe(false);
  if (!pack.prices) throw new Error("Missing prices");
  expect(Reflect.set(pack.prices, "length", 0)).toBe(false);
  expect(Reflect.set(pack.prices[0], "amountCents", "2")).toBe(false);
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
