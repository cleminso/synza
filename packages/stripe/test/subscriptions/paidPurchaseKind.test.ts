import { assert, it } from "@effect/vitest";
import { paidPurchaseKind } from "../../src/subscriptions/continuePaidPurchase.ts";

// @lat: [[subscriptions#Immediate upgrade charges]]
it("selects immediate execution only for a higher same-currency, same-interval paid target", () => {
  const source = { planId: "source", amountMinor: 2000n, currency: "usd", billingInterval: "month" };
  const target = { ...source, planId: "target", amountMinor: 4000n };
  assert.strictEqual(paidPurchaseKind(source, target, false), "upgrade");
  assert.strictEqual(paidPurchaseKind(source, { ...target, amountMinor: 1000n }, false), "schedule");
  assert.strictEqual(paidPurchaseKind(source, { ...target, billingInterval: "year" }, false), "schedule");
  assert.strictEqual(paidPurchaseKind(source, { ...target, currency: "eur" }, false), "crossCurrencyCancellation");
});
