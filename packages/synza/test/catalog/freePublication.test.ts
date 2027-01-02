import { assert, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { JazzError } from "jazz-tools/effect";

import { feature, plan } from "synza";

import type { ReadMappings } from "#catalog/mappings.ts";
import { resolveDefaults } from "#catalog/offers.ts";
import { previewCatalog, syncCatalog } from "#catalog/publication.ts";
import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";

import { free } from "../customer/free.ts";
import { app, database } from "../jazz/memory.ts";

const context = Effect.gen(function* () {
  const db = yield* database;
  return {
    db,
    tables: app,
    destination: "test",
    catalog: prepareCatalog([free], "usd"),
    provider: {
      catalog: {
        mappings: () => Effect.die("Unexpected provider read"),
        syncPlan: () => Effect.die("Unexpected provider synchronization"),
      },
    },
    storage: { type: "memory", appId: "test" },
  };
});

// @lat: [[catalog#Choose default Plans]]
it.effect("batches default lookups without mixing retained terms between Plans", () =>
  Effect.gen(function* () {
    const { db } = yield* context;
    const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
    const make = (id: string, limit: number, group = id) =>
      plan({ id, group, default: true, includes: [credits({ limit, reset: "day" })] });
    const catalog = prepareCatalog([make("b", 2), make("a", 1), make("c", 1)], "usd");
    // Old C shares current B's terms. Independent ID and hash filters would include C.
    const old = prepareCatalog([make("a", 2), make("c", 2, "b")], "usd");
    assert.strictEqual(old.entries[1].commercialHash, catalog.entries[0].commercialHash);
    for (const entry of [...old.entries, catalog.entries[1], catalog.entries[0]])
      yield* acceptVersion(db, app, entry, "usd");
    let reads = 0;
    const offers = yield* db.serializableTransaction((tx) =>
      resolveDefaults(
        {
          all: (query) => {
            reads++;
            return tx.all(query);
          },
          one: (query) => {
            reads++;
            return tx.one(query);
          },
        },
        { tables: app, catalog },
      ),
    );
    assert.deepStrictEqual(
      offers.map(({ planVersion, inclusions }) => [
        planVersion.planId,
        inclusions.map((item) => item.limit),
      ]),
      [
        ["b", [2n]],
        ["a", [1n]],
      ],
    );
    assert.isBelow(reads, catalog.entries.length);
  }),
);

// @lat: [[publishCatalog#Before push]]
it.effect("previews and reuses Free terms without provider calls", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    const preview = yield* previewCatalog(ctx);
    assert.isTrue(preview.hasChanges);
    assert.strictEqual(preview.plans[0].action, "create");
    assert.isEmpty(yield* ctx.db.all(app.synza_plan_version));
    yield* syncCatalog(ctx);
    const versions = yield* ctx.db.all(app.synza_plan_version);
    assert.lengthOf(versions, 1);
    const ready = yield* previewCatalog(ctx);
    assert.isFalse(ready.hasChanges);
    assert.deepInclude(ready.plans[0], { action: "unchanged", version: 1n, missing: [] });
    yield* syncCatalog(ctx);
    assert.deepStrictEqual(yield* ctx.db.all(app.synza_plan_version), versions);
    assert.isEmpty(yield* ctx.db.all(app.synza_activity_log));
  }),
);

// @lat: [[catalog#Validate declarations]]
it.effect("rejects incompatible terms introduced after preview and preserves retained units", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const other = plan({ id: "other", includes: [tokens({ limit: 1, reset: "month" })] });
    const revised = { ...ctx, catalog: prepareCatalog([other], "usd") };
    yield* previewCatalog(revised);
    yield* syncCatalog(ctx);
    const features = yield* ctx.db.all(app.synza_feature);
    const error = yield* Effect.flip(syncCatalog(revised));
    const failure = Redacted.value(error.cause);
    assert(failure._tag === "FeatureConflict");
    assert.deepInclude(failure, {
      planId: "other",
      featureId: "credits",
      field: "unit",
      retainedValue: "credit",
    });
    assert.match(failure.message, /new Feature ID/);
    assert.deepStrictEqual(yield* ctx.db.all(app.synza_feature), features);
    assert.lengthOf(yield* ctx.db.all(app.synza_plan_version), 1);
  }),
);

// @lat: [[catalogPublication#Acceptance boundaries]]
it.effect("preview requires billing evidence for each paid choice", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    const paid = plan({ id: "pro", prices: [{ interval: "year", amount: 10 }] });
    const catalog = prepareCatalog([paid], "usd");
    const { planVersionId } = yield* acceptVersion(ctx.db, app, catalog.entries[0], "usd");
    const inspect = (mappings: ReadMappings) =>
      previewCatalog({
        ...ctx,
        catalog,
        provider: { catalog: { ...ctx.provider.catalog, mappings } },
      });
    const preview = yield* inspect(() => Effect.succeed([]));
    assert.strictEqual(preview.plans[0].action, "sync");
    assert.deepStrictEqual(preview.plans[0].missing, paid.prices);
    const unrelated = yield* Effect.flip(
      inspect(() =>
        Effect.succeed([
          { interval: "month", intervalCount: 2, providerPriceId: "other" },
        ] as const),
      ),
    );
    assert.deepInclude(unrelated, { planVersionId, field: "billing cycle month/2" });
    for (const fault of [
      { _tag: "PriceReferenceConflict", planVersionId, field: "Price" } as const,
      new JazzError({ operation: "all", cause: "offline" }),
    ]) {
      assert.strictEqual(yield* Effect.flip(inspect(() => Effect.fail(fault))), fault);
    }
  }),
);
