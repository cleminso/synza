import { assert, describe, it } from "@effect/vitest";

import { CatalogValidationError, feature, plan } from "synza";
import { validateCatalog } from "synza/effect";

// @lat: [[declarations#Feature and Plan declarations]]
// @lat: [[catalog#Plan feature terms]]
describe("Feature inclusions", () => {
  it("reuses a metered Feature with Plan-specific limits and reset intervals", () => {
    const messages = feature({ id: "messages", kind: "metered", unit: "message" });

    for (const reset of ["day", "week", "month", "year"] as const) {
      const inclusion = messages({ limit: 1, reset });
      assert.strictEqual(inclusion.id, "messages");
      assert.strictEqual(inclusion.kind, "metered");
      assert.strictEqual(inclusion.unit, "message");
      assert.strictEqual(inclusion.limit, 1);
      assert.strictEqual(inclusion.reset, reset);
    }
    assert.strictEqual(
      messages({ limit: Number.MAX_SAFE_INTEGER, reset: "month" }).limit,
      Number.MAX_SAFE_INTEGER,
    );
  });

  it("rejects limits that are not positive safe integers", () => {
    const messages = feature({ id: "messages", kind: "metered", unit: "message" });

    for (const limit of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN]) {
      assert.throws(() => messages({ limit, reset: "month" }), CatalogValidationError);
    }
  });

  it("resolves omitted replacement policy to Fresh and preserves Continue", () => {
    const messages = feature({ id: "messages", kind: "metered", unit: "message" });

    assert.strictEqual(messages({ limit: 10, reset: "month" }).replacementPolicy, "fresh");
    assert.strictEqual(
      messages({ limit: 10, reset: "month", replacementPolicy: "continue" }).replacementPolicy,
      "continue",
    );
  });

  it("includes Boolean access without allowance terms", () => {
    const exports = feature({ id: "exports", kind: "boolean" });
    const inclusion = exports();

    assert.strictEqual(inclusion.id, "exports");
    assert.strictEqual(inclusion.kind, "boolean");
    for (const term of ["limit", "reset", "replacementPolicy"]) {
      assert.isFalse(term in inclusion);
    }
    assert.strictEqual(plan({ id: "free", includes: [inclusion] }).includes[0], inclusion);
  });
});

// @lat: [[catalog#Pricing, currency, and amount units]]
describe("Plan pricing", () => {
  it("declares a Free Plan by omitting price", () => {
    const free = plan({ id: "free", includes: [] });

    assert.isUndefined(free.price);
  });

  it("normalizes major-unit prices to whole cents with ties rounded upward", () => {
    for (const [amount, amountMinor] of [
      [19, 1_900n],
      [1.004, 100n],
      [1.005, 101n],
      [1.006, 101n],
      [0.005, 1n],
      [999_999.99, 99_999_999n],
    ] as const) {
      const paid = plan({
        id: "paid",
        includes: [],
        price: { amount, interval: "month" },
      });

      assert.deepStrictEqual(paid.price, { amountMinor, interval: "month" });
    }
  });

  it("preserves an annual billing interval independently of allowance reset", () => {
    const messages = feature({ id: "messages", kind: "metered", unit: "message" });
    const paid = plan({
      id: "paid",
      includes: [messages({ limit: 10, reset: "day" })],
      price: { amount: 20, interval: "year" },
    });

    assert.deepStrictEqual(paid.price, { amountMinor: 2_000n, interval: "year" });
    assert.strictEqual(paid.includes[0].reset, "day");
  });

  it("rejects zero, amounts rounded to zero, and amounts outside the paid bounds", () => {
    for (const amount of [0, 0.004, -1, 1_000_000, Infinity, NaN]) {
      assert.throws(
        () => plan({ id: "paid", includes: [], price: { amount, interval: "month" } }),
        CatalogValidationError,
      );
    }
  });
});

// @lat: [[declarations#Validation]]
// @lat: [[catalog#Catalog validation]]
describe("Catalog declaration validation", () => {
  it("accepts boundary IDs and rejects IDs outside the declared format", () => {
    for (const id of ["a", "a0_-", "a".repeat(64)]) {
      assert.strictEqual(feature({ id, kind: "boolean" }).id, id);
      assert.strictEqual(plan({ id, includes: [] }).id, id);
    }
    for (const id of ["", "Uppercase", "has space", "a".repeat(65)]) {
      assert.throws(() => feature({ id, kind: "boolean" }), CatalogValidationError);
      assert.throws(() => plan({ id, includes: [] }), CatalogValidationError);
    }
  });

  it("rejects repeated Feature inclusions even when their terms differ", () => {
    const messages = feature({ id: "messages", kind: "metered", unit: "message" });

    assert.throws(
      () =>
        plan({
          id: "pro",
          includes: [
            messages({ limit: 10, reset: "month" }),
            messages({ limit: 20, reset: "year" }),
          ],
        }),
      CatalogValidationError,
    );
  });

  it("rejects duplicate Plan IDs within a catalog", () => {
    const first = plan({ id: "pro", includes: [] });
    const second = plan({ id: "pro", includes: [] });

    assert.throws(() => validateCatalog([first, second]), CatalogValidationError);
  });

  it("rejects conflicting Feature kinds across Plans", () => {
    const booleanAccess = feature({ id: "messages", kind: "boolean" });
    const meteredAccess = feature({ id: "messages", kind: "metered", unit: "message" });
    const free = plan({ id: "free", includes: [booleanAccess()] });
    const pro = plan({
      id: "pro",
      includes: [meteredAccess({ limit: 10, reset: "month" })],
    });

    assert.throws(() => validateCatalog([free, pro]), CatalogValidationError);
  });
});

// @lat: [[catalog#Groups and defaults]]
describe("Catalog Groups and defaults", () => {
  it("rejects a default without a Group", () => {
    assert.throws(
      () => plan({ id: "free", includes: [], isDefault: true }),
      CatalogValidationError,
    );
  });

  it("rejects multiple defaults in the same Group", () => {
    const free = plan({ id: "free", includes: [], group: "main", isDefault: true });
    const pro = plan({ id: "pro", includes: [], group: "main", isDefault: true });

    assert.throws(() => validateCatalog([free, pro]), CatalogValidationError);
  });

  it("accepts independent Group defaults, paid defaults, and ungrouped Plans", () => {
    const free = plan({ id: "free", includes: [], group: "main", isDefault: true });
    const paid = plan({
      id: "paid",
      includes: [],
      group: "extra",
      isDefault: true,
      price: { amount: 20, interval: "month" },
    });
    const first = plan({ id: "first", includes: [] });
    const second = plan({ id: "second", includes: [] });

    assert.doesNotThrow(() => validateCatalog([free, paid, first, second]));
  });
});
