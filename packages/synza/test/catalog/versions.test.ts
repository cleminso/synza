import { assert, it } from "@effect/vitest";

import { feature, plan } from "synza/catalog";

import type { Inclusion } from "#catalog/declarations.ts";
import { compareInclusions, matchesPlanTerms } from "#catalog/versions.ts";

// @lat: [[catalog#Publish and update Plans#Plan versions]]
it("rejects a changed amount or cycle count within a price list", () => {
  const monthly = { interval: "month", amount: 1 } as const;
  const yearly = { interval: "year", amount: 10 } as const;
  const retained = {
    groupId: null,
    isDefault: false,
    priceCurrency: "usd",
    prices: plan({ id: "pro", prices: [monthly, yearly] }).prices,
  };
  for (const prices of [
    [monthly, { ...yearly, amount: 11 }],
    [{ ...monthly, intervalCount: 2 }, yearly],
  ]) {
    assert.isFalse(matchesPlanTerms(plan({ id: "pro", prices }), "usd", retained));
  }
});

// @lat: [[catalog#Publish and update Plans#Plan versions]]
it("ignores inclusion order but distinguishes reset, removal and unit conflicts", () => {
  const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
  const premium = feature({ id: "premium", kind: "boolean" });
  const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
  const retained = [
    {
      feature: { featureId: "credits", kind: "metered", unit: "credit" },
      limit: 10n,
      resetInterval: "month",
    },
    {
      feature: { featureId: "premium", kind: "boolean", unit: null },
      limit: null,
      resetInterval: null,
    },
  ] as const;
  const monthly = credits({ limit: 10, reset: "month" });
  const yearly = credits({ limit: 10, reset: "year" });
  const incompatible = tokens({ limit: 10, reset: "month" });
  const compare = (includes: readonly Inclusion[]) =>
    compareInclusions(plan({ id: "pro", includes }), retained);
  assert.strictEqual(compare([premium(), monthly]), "match");
  assert.strictEqual(compare([premium(), yearly]), "different");
  assert.strictEqual(compare([monthly]), "different");
  assert.deepInclude(compare([premium(), incompatible]), {
    _tag: "FeatureConflict",
    featureId: "credits",
    field: "unit",
    retainedValue: "credit",
  });
});
