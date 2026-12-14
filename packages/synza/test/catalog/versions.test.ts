import { assert, it } from "@effect/vitest";

import { feature, plan } from "synza/catalog";

import { matchesVersion } from "#catalog/versions.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const premium = feature({ id: "premium", kind: "boolean" });
const monthly = { interval: "month", amount: 1.005 } as const;
const yearly = { interval: "year", amount: 10 } as const;
const terms = {
  id: "pro",
  group: "base",
  includes: [premium(), credits({ limit: 10, reset: "month" })],
  prices: [monthly, yearly],
};
const retained = {
  groupId: "base",
  isDefault: false,
  priceCurrency: "usd",
  prices: plan(terms).prices,
  inclusions: [
    { feature: { featureId: "credits" }, limit: 10n, resetInterval: "month" },
    { feature: { featureId: "premium" }, limit: null, resetInterval: null },
  ],
};

// @lat: [[catalog#Publish and update Plans#Plan versions]]
it("matches by Feature and normalized cycle, not name or order", () => {
  const declared = plan({
    ...terms,
    name: "Renamed",
    prices: [yearly, { ...monthly, intervalCount: 1, amount: 1.01 }],
  });
  assert.isTrue(matchesVersion(declared, "usd", retained));
  assert.isFalse(matchesVersion(declared, "eur", retained));
});

// @lat: [[catalog#Publish and update Plans#Plan versions]]
it("distinguishes Group, default, allowance, Feature and cycle changes", () => {
  for (const change of [
    { group: "other" },
    { default: true },
    { includes: [premium(), credits({ limit: 11, reset: "month" })] },
    { includes: [premium(), credits({ limit: 10, reset: "year" })] },
    { includes: [credits({ limit: 10, reset: "month" })] },
    { prices: [monthly, { ...yearly, amount: 11 }] },
    { prices: [{ ...monthly, intervalCount: 2 }, yearly] },
  ]) {
    assert.isFalse(matchesVersion(plan({ ...terms, ...change }), "usd", retained));
  }
});
