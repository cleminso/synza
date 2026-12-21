import { assert, it } from "@effect/vitest";

import { feature, plan } from "synza/catalog";
import type { Plan } from "synza/catalog";

import { prepareCatalog } from "#catalog/versions.ts";

function commercialHash(plan: Plan, currency: "usd" | "eur") {
  return prepareCatalog([plan], currency).entries[0].commercialHash;
}

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const premium = feature({ id: "premium", kind: "boolean" });
const monthly = { interval: "month", amount: 1.005 } as const;
const yearly = { interval: "year", amount: 10 } as const;
const pro = plan({
  id: "pro",
  group: "base",
  prices: [monthly, yearly],
  includes: [premium(), credits({ limit: 10, reset: "month" })],
});

// @lat: [[catalog#Publish and update Plans#Plan versions]]
it("uses normalized commercial terms, independent of order, policy and display", () => {
  const hash = commercialHash(pro, "usd");
  assert.notStrictEqual(commercialHash(pro, "eur"), hash);
  const reordered = plan({
    ...pro,
    name: "Pro",
    includes: [...pro.includes].reverse(),
    prices: [yearly, { ...monthly, amount: 1.01, intervalCount: 1 }],
  });
  assert.strictEqual(commercialHash(reordered, "usd"), hash);
  const free = plan({ id: "free", group: "base" });
  assert.strictEqual(
    commercialHash(free, "usd"),
    commercialHash({ ...free, default: true }, "usd"),
  );
  for (const prices of [
    [monthly],
    [monthly, { ...yearly, amount: 11 }],
    [{ ...monthly, intervalCount: 2 }, yearly],
  ]) {
    assert.notStrictEqual(commercialHash(plan({ ...pro, prices }), "usd"), hash);
  }
  for (const includes of [[premium()], [premium(), credits({ limit: 10, reset: "year" })]]) {
    assert.notStrictEqual(commercialHash({ ...pro, includes }, "usd"), hash);
  }
  const pack = plan({ id: "pack", prices: [{ amount: 1 }] });
  assert.strictEqual(
    commercialHash(pack, "usd"),
    commercialHash({ ...pack, allowQuantity: true }, "usd"),
  );
});
