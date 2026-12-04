import { Effect } from "effect";
import { expect, it } from "vitest";

import { feature, plan, validateCatalog } from "../../src/catalog/declarations.ts";
import { feature as publicFeature, plan as publicPlan } from "../../src/catalog/index.ts";
import {
  acceptReadyVersions,
  currentReadyVersions,
  evaluateCatalog,
  retainCatalogVersions,
  decodeCommercialTerms,
} from "../../src/catalog/versions.ts";
import { billingStorage } from "../support/billing.ts";

// @lat: [[catalog#Version publication]], [[catalog#Purchase version selection]]
it("keeps exact versions separate from readiness and renames without replacing terms", async () => {
  const { jazz, db, tables } = await billingStorage();
  try {
    const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
    expect(publicFeature).toBe(feature);
    expect(publicPlan).toBe(plan);
    const declaration = (name: string, limit: number) =>
      plan({ id: "free", name, includes: [credits({ limit, reset: "month" })] });
    const first = declaration("First", 10);
    validateCatalog([first]);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.includes)).toBe(true);
    const retained = await Effect.runPromise(retainCatalogVersions(db, tables, { plans: [first] }));
    expect(await Effect.runPromise(currentReadyVersions(db, tables))).toEqual([]);
    await Effect.runPromise(acceptReadyVersions(db, tables, retained, () => Effect.void));
    const renamed = await Effect.runPromise(
      retainCatalogVersions(db, tables, {
        plans: [declaration("Renamed", 10)],
      }),
    );
    expect(renamed).toEqual(retained);
    const preview = await Effect.runPromise(
      evaluateCatalog(db, tables, {
        plans: [declaration("Renamed", 20)],
      }),
    );
    expect(preview[0]).toMatchObject({ action: "createVersion", version: 2n, versionId: null });
    expect(await Effect.runPromise(db.all(tables.synza_products))).toHaveLength(1);
    const second = await Effect.runPromise(
      retainCatalogVersions(db, tables, {
        plans: [declaration("Renamed", 20)],
      }),
    );
    expect(second[0]!.version).toBe(2n);
    expect((await Effect.runPromise(currentReadyVersions(db, tables)))[0]!.id).toBe(
      retained[0]!.id,
    );
    expect(() => validateCatalog([{ ...first }])).toThrow("invalid or duplicate Plan");
  } finally {
    await jazz.close();
  }
});

// @lat: [[catalog#Purchase version selection]]
it("preserves verifier failure identity and does not accept readiness after rejection", async () => {
  const { jazz, db, tables } = await billingStorage();
  try {
    const paid = plan({ id: "paid", includes: [], price: { amount: 1.005, interval: "month" } });
    expect(paid.price!.amountMinor).toBe(101n);
    const retained = await Effect.runPromise(
      retainCatalogVersions(db, tables, {
        plans: [paid],
        taxTreatment: "exclusive",
      }),
    );
    const rejection = new Error("Verifier rejection");
    const failure = await Effect.runPromise(
      Effect.flip(acceptReadyVersions(db, tables, retained, () => Effect.fail(rejection))),
    );
    expect(failure).toBe(rejection);
    expect(await Effect.runPromise(currentReadyVersions(db, tables))).toEqual([]);
    const rows = await Effect.runPromise(db.all(tables.synza_products));
    expect(rows[0]!.publishedAt).toBeNull();
  } finally {
    await jazz.close();
  }
});

// @lat: [[catalog#Pricing, currency, and amount units]], [[catalog#Tax treatment]]
it("decodes complete free or recurring terms and rejects partial pricing", () => {
  const free = {
    groupId: null,
    isDefault: false,
    amountMinor: null,
    currency: null,
    billingInterval: null,
    taxTreatment: null,
  } as const;
  expect(decodeCommercialTerms(free)).toMatchObject({ kind: "free" });
  expect(() => decodeCommercialTerms({ ...free, amountMinor: 100n })).toThrow("Invalid");
  expect(
    decodeCommercialTerms({
      ...free,
      amountMinor: 100n,
      currency: "usd",
      billingInterval: "month",
      taxTreatment: "exclusive",
    }),
  ).toMatchObject({ kind: "recurring", amountMinor: 100n });
});
