import { expect, expectTypeOf, it } from "@effect/vitest";
import { Schema } from "effect";

import { feature, plan, validatePlans } from "synza/catalog";

const access = feature({ id: "access", kind: "boolean" });
const credits = feature({ id: "credits", kind: "metered", unit: "credit" });

// @lat: [[catalog#Define Features]]
it("returns decoded Features without host fields", () => {
  const flag = feature({ id: "access", kind: "boolean", label: "Access" })();
  expect(flag).not.toHaveProperty("label");
  expectTypeOf(flag).not.toHaveProperty("label");
  expectTypeOf(flag.id).toEqualTypeOf<"access">();
  const usage = feature({ id: "usage", kind: "metered", unit: "gb", label: "Usage" });
  expect(usage({ limit: 1 })).not.toHaveProperty("label");
});

// @lat: [[catalog#Validate declarations]]
it("returns decoded Plan inclusions rather than caller-owned values", () => {
  const inclusion = { ...credits({ limit: 5, reset: "day" }), label: "Credits" };
  const offer = plan({ id: "free", includes: [inclusion] });
  inclusion.limit = -1;
  const [configured] = offer.includes;
  expect(configured.limit).toBe(5);
  expect(configured).not.toHaveProperty("label");
  expectTypeOf(configured).not.toHaveProperty("label");
  expectTypeOf(configured.unit).toEqualTypeOf<"credit">();
});

// @lat: [[catalog#Validate declarations]]
it("rejects non-Plan entries at compile time and at runtime", () => {
  // @ts-expect-error The public validator accepts Plan declarations only.
  expect(() => validatePlans([123])).toThrow();
});

// @lat: [[catalog#Define Features]]
it("rejects invalid IDs, blank units, and forbidden Boolean fields", () => {
  expect(() => feature({ id: "Bad", kind: "boolean" })).toThrow();
  expect(() => feature({ id: "credits", kind: "metered", unit: "  " })).toThrow();
  const invalid = { ...access(), unit: undefined };
  expect(() => validatePlans([{ id: "free", includes: [invalid] }])).toThrow();
});

// @lat: [[catalog#Include Features in Plans]]
it("rejects allowances on Boolean inclusions", () => {
  // @ts-expect-error Boolean Features take no arguments.
  expect(() => access({ limit: 1 })).toThrow(/access.*no allowance/);
});

// @lat: [[catalog#Include Features in Plans]]
it("requires safe positive limits and a reset only for Free and recurring Plans", () => {
  for (const limit of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => credits({ limit })).toThrow(
      expect.objectContaining({
        message: expect.stringMatching(/credits[\s\S]*limit/),
        cause: expect.any(Schema.SchemaError),
      }),
    );
  }
  const pack = credits({ limit: 1 });
  const recurring = credits({ limit: 1, reset: "month" });
  expect(() => plan({ id: "free", includes: [pack] })).toThrow(/requires a reset/);
  expect(() =>
    plan({ id: "pro", prices: [{ amount: 1, interval: "year" }], includes: [pack] }),
  ).toThrow(/requires a reset/);
  expect(() => plan({ id: "pack", prices: [{ amount: 1 }], includes: [recurring] })).toThrow(
    /forbids a reset/,
  );
});

// @lat: [[catalog#Set prices and billing cycles]]
it("rejects duplicate cycles after applying the default count", () => {
  const price = { amount: 1, interval: "month" } as const;
  expect(() => plan({ id: "pro", prices: [price, { ...price, intervalCount: 1 }] })).toThrow(
    /Duplicate billing cycle/,
  );
});

// @lat: [[catalog#Include Features in Plans]]
it("accepts allowances only on metered inclusions", () => {
  const input = { id: "credits", kind: "metered", unit: "credit" } as const;
  const limited = { ...input, limit: 1 };
  const resetting = { ...input, reset: "day" } as const;
  // @ts-expect-error Limits belong to inclusions.
  expect(() => feature(limited)).toThrow(/Allowances/);
  // @ts-expect-error Resets belong to inclusions.
  expect(() => feature(resetting)).toThrow(/Allowances/);
  const inclusion = credits({ limit: 1, reset: "day" });
  expectTypeOf(inclusion.limit).toEqualTypeOf<number>();
  expect(inclusion).toEqual({ ...input, limit: 1, reset: "day" });
});

// @lat: [[catalog#Include Features in Plans]]
it("keeps allowance values supplied by prototype getters", () => {
  class Terms {
    get limit() {
      return 5;
    }
    get reset() {
      return "day" as const;
    }
  }
  expect(credits(new Terms())).toMatchObject({ limit: 5, reset: "day" });
});

// @lat: [[catalog#Include Features in Plans]]
it("uses the validated limit even if the getter changes", () => {
  let limit = 5;
  const terms = {
    get limit() {
      const current = limit;
      limit = -1;
      return current;
    },
  };
  expect(credits(terms).limit).toBe(5);
});

// @lat: [[catalog#Set prices and billing cycles]]
it("rejects zero and fractional recurring cycle counts", () => {
  for (const intervalCount of [0, 1.5]) {
    expect(() =>
      plan({ id: "pro", prices: [{ amount: 1, interval: "month", intervalCount }] }),
    ).toThrow();
  }
});

// @lat: [[catalog#Set prices and billing cycles]]
it("requires a single one-time price without a cycle count", () => {
  const once = { amount: 1 };
  // @ts-expect-error An omitted interval means a one-time price.
  expect(() => plan({ id: "pack", prices: [{ amount: 1, intervalCount: 1 }] })).toThrow(
    /intervalCount/,
  );
  expect(() => plan({ id: "pack", prices: [once, { amount: 2 }] })).toThrow();
  expect(() => plan({ id: "pack", prices: [{ amount: 2, interval: "month" }, once] })).toThrow();
});

// @lat: [[catalog#Set prices and billing cycles]]
it("rejects empty prices instead of declaring a Free Plan", () => {
  expect(() => plan({ id: "empty", prices: [] })).toThrow(/prices/);
});

// @lat: [[catalog#Validate declarations]]
it("rejects repeated Features both at declaration and during catalog validation", () => {
  const input = { id: "free", includes: [access(), access()] };
  expect(() => plan(input)).toThrow(/Repeated Feature/);
  expect(() => validatePlans([input])).toThrow(/Repeated Feature/);
});

// @lat: [[catalog#Choose default Plans]]
it("rejects a default without a Group", () => {
  expect(() => plan({ id: "free", default: true })).toThrow(/requires a Group/);
});

// @lat: [[catalog#Choose default Plans]]
it("rejects an ungrouped default even if the default getter changes", () => {
  let isDefault = true;
  const free = {
    id: "free",
    includes: [],
    get default() {
      const current = isDefault;
      isDefault = false;
      return current;
    },
  };
  expect(() => validatePlans([free])).toThrow(/requires a Group/);
});

// @lat: [[catalog#Choose default Plans]]
it("rejects a second Free Plan in the same Group regardless of default policy", () => {
  const free = plan({ id: "free", group: "base" });
  const other = plan({ id: "other", group: "base" });
  for (const plans of [
    [free, other],
    [
      { ...free, default: true },
      { ...other, default: false },
    ],
    [free, { ...other, default: true }],
    [
      { ...free, default: true },
      { ...other, default: true },
    ],
  ])
    expect(() => validatePlans(plans)).toThrow(/Free Plan.*base.*free.*other/);
});

// @lat: [[catalog#Choose default Plans]]
it("rejects recurring and one-time paid defaults", () => {
  for (const interval of ["month", "once"] as const) {
    expect(() =>
      plan({ id: "paid", group: "base", default: true, prices: [{ interval, amount: 1 }] }),
    ).toThrow(/paid.*Free Plan/);
  }
});

// @lat: [[catalog#Validate declarations]]
it("rejects unsupported Plan fields even when inherited or non-enumerable", () => {
  class Legacy {
    id = "premium";
    includes = [];
    get price() {
      return { amount: 5 };
    }
  }
  const hidden = Object.defineProperty({ id: "free", includes: [] }, "replacementPolicy", {
    value: "replace",
  });
  const plain = { id: "free", includes: [] };
  for (const input of [
    new Legacy(),
    hidden,
    { ...plain, price: { amount: 1 } },
    { ...plain, replacementPolicy: "replace" },
  ]) {
    expect(() => validatePlans([input])).toThrow(/Unsupported Plan field/);
    expect(() => plan(input)).toThrow(/Unsupported Plan field/);
  }
});

// @lat: [[catalog#Choose default Plans]]
it("preserves a default and Group supplied by prototype getters", () => {
  class DefaultPlan {
    id = "free";
    get default() {
      return true;
    }
    get group() {
      return "base";
    }
  }
  expect(plan(new DefaultPlan())).toMatchObject({ default: true, group: "base" });
});

// @lat: [[catalog#Register Plans]]
it("preserves declared identifiers through validation without exposing host fields", () => {
  const usage = { ...credits({ limit: 1, reset: "day" }), label: "Usage" };
  const validated = validatePlans([{ id: "free", includes: [usage] }, plan({ id: "basic" })]);
  expectTypeOf(validated[0].id).toEqualTypeOf<"free">();
  expectTypeOf(validated[1].id).toEqualTypeOf<"basic">();
  expectTypeOf<(typeof validated)[number]["includes"][number]["id"]>().toEqualTypeOf<"credits">();
  const [configured] = validated[0].includes;
  expectTypeOf(configured).not.toHaveProperty("label");
  expect(configured).not.toHaveProperty("label");
});

// @lat: [[catalog#Register Plans]]
it("infers declared IDs without promising optional inclusions", () => {
  const optional = (enabled: boolean) =>
    plan({ id: "free", includes: enabled ? [access()] : undefined });
  const plans = [
    optional(false),
    plan({ id: "paid", includes: [credits({ limit: 1 })], prices: [{ amount: 1 }] }),
    plan({ id: "empty" }),
  ];
  type Offer = (typeof plans)[number];
  expectTypeOf<Offer["id"]>().toEqualTypeOf<"free" | "paid" | "empty">();
  expectTypeOf<Offer["includes"][number]["id"]>().toEqualTypeOf<"access" | "credits">();
  expectTypeOf(optional(false).includes.length).toEqualTypeOf<0 | 1>();
  expect(optional(false).includes).toEqual([]);
  expect(optional(true).includes).toEqual([access()]);
});

// @lat: [[catalog#Set prices and billing cycles]]
it("rounds decimal ties up and enforces the amount bounds before rounding", () => {
  const price = (amount: number) => plan({ id: "pack", prices: [{ amount }] }).prices?.[0];
  expect(price(0.005)?.amountCents).toBe("1");
  expect(price(1.005)?.amountCents).toBe("101");
  expect(price(1.004)?.amountCents).toBe("100");
  expect(price(10)?.amountCents).toBe("1000");
  expect(price(999999.99)?.amountCents).toBe("99999999");
  const prices = [
    { amount: 1, interval: "month" },
    { amount: 0.004, interval: "year" },
  ] as const;
  expect(() => plan({ id: "pro", prices })).toThrow(
    expect.objectContaining({
      message: expect.stringMatching(/pro.*prices\[1\]\.amount.*0\.005/),
      cause: expect.any(Schema.SchemaError),
    }),
  );
  expect(() => price(999999.991)).toThrow();
});

// @lat: [[catalog#Include Features in Plans]]
it("allows different limits and resets for the same Feature across Plans", () => {
  const free = plan({ id: "free", includes: [credits({ limit: 1, reset: "day" })] });
  const pro = plan({
    id: "pro",
    includes: [credits({ limit: 100, reset: "month" })],
    prices: [{ amount: 10, interval: "month" }],
  });
  expect(validatePlans([free, pro])).toEqual([free, pro]);
});

// @lat: [[catalog#Validate declarations]]
it("rejects duplicate Plan IDs despite different terms and a changing ID getter", () => {
  let id = "free";
  const duplicate = {
    get id() {
      const current = id;
      id = "pro";
      return current;
    },
    includes: [access()],
  };
  const free = plan({ id: "free" });
  expect(() => validatePlans([free, duplicate])).toThrow(/Duplicate Plan: free/);
});

// @lat: [[catalog#Validate declarations]]
it("rejects a different kind or unit for the same Feature ID across Plans", () => {
  const flag = feature({ id: "credits", kind: "boolean" });
  const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
  const allowance = { limit: 1, reset: "day" } as const;
  const free = plan({ id: "free", includes: [credits(allowance)] });
  for (const inclusion of [flag(), tokens(allowance)]) {
    const other = plan({ id: "other", includes: [inclusion] });
    expect(() => validatePlans([free, other])).toThrow(/Conflicting Feature/);
  }
});
