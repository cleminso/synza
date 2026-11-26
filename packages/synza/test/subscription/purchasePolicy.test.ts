import { assert, it } from "@effect/vitest";
import { selectPaidPurchaseTransition as paidPurchaseKind } from "../../src/subscription/purchase.policy.ts";

// @lat: [[subscriptions#Immediate upgrade charges]]
it("selects immediate execution only for a higher same-currency, same-interval paid target", () => {
  const source = {
    planId: "source",
    amountMinor: 2000n,
    currency: "usd",
    billingInterval: "month",
  };
  const target = { ...source, planId: "target", amountMinor: 4000n };
  assert.strictEqual(paidPurchaseKind(source, target, false), "upgrade");
  assert.strictEqual(
    paidPurchaseKind(source, { ...target, amountMinor: 1000n }, false),
    "schedule",
  );
  assert.strictEqual(
    paidPurchaseKind(source, { ...target, billingInterval: "year" }, false),
    "schedule",
  );
  assert.strictEqual(
    paidPurchaseKind(source, { ...target, currency: "eur" }, false),
    "crossCurrency",
  );
});

// @lat: [[subscriptions#Plan selection]]
it("distinguishes Free sources, paid-to-Free, and same-Plan resume", () => {
  const paid = { planId: "source", amountMinor: 2000n, currency: "usd", billingInterval: "month" };
  const free = { planId: "free", amountMinor: null, currency: null, billingInterval: null };
  assert.strictEqual(paidPurchaseKind(free, paid, false), undefined);
  assert.strictEqual(paidPurchaseKind(free, free, true), undefined);
  assert.strictEqual(paidPurchaseKind(paid, free, false), "free");
  assert.strictEqual(paidPurchaseKind(paid, paid, true), "resume");
});

// @lat: [[subscriptions#Plan selection]]
it("schedules equal price and both interval changes without monthly-equivalent comparisons", () => {
  const monthly = {
    planId: "monthly",
    amountMinor: 2000n,
    currency: "usd",
    billingInterval: "month",
  };
  const yearly = {
    planId: "yearly",
    amountMinor: 20000n,
    currency: "usd",
    billingInterval: "year",
  };
  assert.strictEqual(paidPurchaseKind(monthly, { ...monthly, planId: "equal" }, false), "schedule");
  assert.strictEqual(paidPurchaseKind(monthly, yearly, false), "schedule");
  assert.strictEqual(paidPurchaseKind(yearly, monthly, false), "schedule");
});

// @lat: [[subscriptions#Cross-currency replacement]]
it("requires a different logical Plan for currency replacement and gives currency priority over interval", () => {
  const source = {
    planId: "source",
    amountMinor: 2000n,
    currency: "usd",
    billingInterval: "month",
  };
  const changed = { ...source, currency: "eur", billingInterval: "year", amountMinor: 1000n };
  assert.strictEqual(paidPurchaseKind(source, changed, false), undefined);
  assert.strictEqual(
    paidPurchaseKind(source, { ...changed, planId: "target" }, false),
    "crossCurrency",
  );
  assert.strictEqual(paidPurchaseKind(source, changed, true), "resume");
});
