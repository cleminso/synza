import { expect, expectTypeOf, it } from "@effect/vitest";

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
  expect(() => access({ limit: 1 })).toThrow(/no allowance/);
});

// @lat: [[catalog#Include Features in Plans]]
it("requires safe positive limits and a reset only for Free and recurring Plans", () => {
  for (const limit of [0, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => credits({ limit })).toThrow();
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

// @lat: [[stripe#Catalogue publication]]
it.each([
  ["month", 36],
  ["year", 3],
] as const)("checks the %s cycle limit", (interval, max) => {
  const price = { amount: 1, interval };
  const offer = plan({ id: "pro", prices: [{ ...price, intervalCount: max }] });
  expect(offer.prices?.[0].intervalCount).toBe(max);
  expect(() => plan({ id: "pro", prices: [{ ...price, intervalCount: max + 1 }] })).toThrow();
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
it("rejects singular price and empty prices instead of declaring a Free Plan", () => {
  const legacy = { id: "legacy", price: { amount: 1 } };
  expect(() => plan(legacy)).toThrow(/Unsupported Plan field/);
  expect(() => plan({ id: "empty", prices: [] })).toThrow(/prices/);
});

// @lat: [[catalog#Validate declarations]]
it("rejects a replacement policy on a Plan", () => {
  const input = { id: "free", replacementPolicy: "replace" };
  expect(() => plan(input)).toThrow(/Unsupported Plan field/);
});

// @lat: [[catalog#Validate declarations]]
it("rejects repeated Features both at declaration and during catalogue validation", () => {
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
it("rejects a second default in the same Group", () => {
  const free = plan({ id: "free", group: "base", default: true });
  const pro = plan({ id: "pro", group: "base", default: true });
  expect(() => validatePlans([free, pro])).toThrow(/Duplicate default/);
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
  expect(() => price(0.004)).toThrow();
  expect(() => price(999999.991)).toThrow();
});

// @lat: [[catalog#Include Features in Plans]]
it("accepts different allowances for the same Feature across Plans", () => {
  const free = plan({ id: "free", includes: [credits({ limit: 1, reset: "day" })] });
  const pro = plan({
    id: "pro",
    includes: [credits({ limit: 100, reset: "month" })],
    prices: [
      { amount: 10, interval: "month" },
      { amount: 100, interval: "year" },
    ],
  });
  expect(validatePlans([free, pro])).toEqual([free, pro]);
});

// @lat: [[catalog#Validate declarations]]
it("rejects duplicate Plan IDs even when the terms differ", () => {
  const first = plan({ id: "free" });
  const second = plan({ id: "free", includes: [access()] });
  expect(() => validatePlans([first, second])).toThrow(/Duplicate Plan/);
});

// @lat: [[catalog#Validate declarations]]
it("rejects duplicate Plan IDs even if the ID getter changes", () => {
  let id = "free";
  const duplicate = {
    get id() {
      const current = id;
      id = "pro";
      return current;
    },
    includes: [],
  };
  const free = plan({ id: "free" });
  expect(() => validatePlans([free, duplicate])).toThrow(/Duplicate Plan: free/);
});

// @lat: [[catalog#Validate declarations]]
it("rejects conflicting kinds for the same Feature ID across Plans", () => {
  const flag = feature({ id: "credits", kind: "boolean" });
  const free = plan({ id: "free", includes: [flag()] });
  const pro = plan({ id: "pro", includes: [credits({ limit: 1, reset: "day" })] });
  expect(() => validatePlans([free, pro])).toThrow(/Conflicting Feature/);
});

// @lat: [[catalog#Validate declarations]]
it("rejects conflicting units for the same Feature ID across Plans", () => {
  const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
  const free = plan({ id: "free", includes: [credits({ limit: 1, reset: "day" })] });
  const other = plan({ id: "other", includes: [tokens({ limit: 1, reset: "day" })] });
  expect(() => validatePlans([free, other])).toThrow(/Conflicting Feature/);
});
