import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { publishCatalog } from "#catalog/publication.ts";
import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";

import { app, database } from "../jazz/memory.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const free = plan({
  id: "free",
  group: "base",
  default: true,
  includes: [credits({ limit: 10, reset: "month" })],
});
const pack = plan({ id: "pack", prices: [{ amount: 1.005 }], includes: [credits({ limit: 100 })] });
const other = plan({ id: "other", group: "base", default: true });
const context = {
  tables: app,
  destination: "test",
  storage: { type: "memory", appId: "test" },
  provider: {
    catalog: {
      mappings: () => Effect.succeed([]),
      publish: () => Effect.die("Unexpected provider publication"),
    },
  },
};
const approve = () => true;

function beforeInclusion(db: JazzDb, gate: Effect.Effect<void, JazzError>): JazzDb {
  return {
    ...db,
    serializableTransaction: (body) =>
      db.serializableTransaction((tx) =>
        body({
          ...tx,
          insert: (table, data, options) => {
            const write = tx.insert(table, data, options);
            return table._table === app.synza_plan_feature._table
              ? Effect.andThen(gate, write)
              : write;
          },
        }),
      ),
  };
}

// @lat: [[catalogPublication#Acceptance boundaries]]
it.effect("retains mixed terms and shares the Feature across versions", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const catalog = prepareCatalog([free, pack], "eur");
    const ready = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    const retained = yield* acceptVersion(db, app, catalog.entries[1], catalog.currency);
    const [storedFree, storedPack] = yield* db.all(app.synza_plan_version.orderBy("planId"));
    assert.deepInclude(storedFree, {
      id: ready.planVersionId,
      version: 1n,
      prices: null,
      priceCurrency: null,
      groupId: "base",
    });
    assert.deepInclude(storedPack, {
      id: retained.planVersionId,
      version: 1n,
      prices: [{ amountCents: "101", interval: "once" }],
      priceCurrency: "eur",
    });
    const features = yield* db.all(app.synza_feature);
    assert.lengthOf(features, 1);
    assert.deepInclude(features[0], { featureId: "credits", kind: "metered", unit: "credit" });
    const inclusions = yield* db.all(app.synza_plan_feature);
    assert.lengthOf(inclusions, 2);
    assert.deepInclude(
      inclusions.find((i) => i.planVersionId === ready.planVersionId),
      { featureId: features[0].id, limit: 10n, resetInterval: "month" },
    );
    assert.deepInclude(
      inclusions.find((i) => i.planVersionId === retained.planVersionId),
      { featureId: features[0].id, limit: 100n, resetInterval: null },
    );
    const activity = yield* db.all(app.synza_activity_log);
    assert.isEmpty(activity);
  }),
);

// @lat: [[catalog#Publish and update Plans#Plan versions]]
it.effect("reuses paid cycles in any order and retains a currency change without readiness", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const month = { interval: "month", amount: 1.005 } as const;
    const year = { interval: "year", amount: 10 } as const;
    const pro = plan({ id: "pro", prices: [month, year] });
    const reordered = plan({ id: "pro", prices: [year, { ...month, amount: 1.01 }] });
    const initial = prepareCatalog([pro, pack], "usd");
    const reorderedCatalog = prepareCatalog([reordered, pack], "usd");
    for (const [index, entry] of initial.entries.entries()) {
      const accepted = yield* acceptVersion(db, app, entry, initial.currency);
      const reused = yield* acceptVersion(
        db,
        app,
        reorderedCatalog.entries[index],
        reorderedCatalog.currency,
      );
      assert.deepStrictEqual(reused, accepted);
    }
    const catalog = prepareCatalog([pro], "eur");
    const changed = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    assert.strictEqual(changed.version, 2n);
    const versions = yield* db.all(
      app.synza_plan_version.where({ planId: "pro" }).orderBy("version"),
    );
    assert.deepStrictEqual(
      versions.map((row) => row.priceCurrency),
      ["usd", "eur"],
    );
    assert.deepStrictEqual(versions[0].prices, [
      { amountCents: "101", interval: "month", intervalCount: 1 },
      { amountCents: "1000", interval: "year", intervalCount: 1 },
    ]);
    const activity = yield* db.all(app.synza_activity_log);
    assert.isEmpty(activity);
  }),
);

// @lat: [[catalog#Publish and update Plans#Plan versions]]
it.effect("reuses the original identity when a host returns to earlier terms", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const changed = plan({
      ...free,
      includes: [credits({ limit: 20, reset: "month" })],
      prices: undefined,
    });
    const numbers = [];
    for (const declaration of [
      free,
      { ...free, name: "Basic" },
      changed,
      free,
      { ...free, group: "next" },
    ]) {
      const catalog = prepareCatalog([declaration], "usd");
      const accepted = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
      numbers.push(accepted.version);
    }
    assert.deepStrictEqual(numbers, [1n, 1n, 2n, 1n, 3n]);
    const versions = yield* db.all(app.synza_plan_version.orderBy("version"));
    assert.deepStrictEqual(
      versions.map((v) => v.version),
      [1n, 2n, 3n],
    );
    const activity = yield* db.all(app.synza_activity_log);
    assert.isEmpty(activity);
    const inclusions = yield* db.all(app.synza_plan_feature);
    assert.deepStrictEqual(
      versions.map((v) => inclusions.find((i) => i.planVersionId === v.id)?.limit),
      [10n, 20n, 10n],
    );
  }),
);

// @lat: [[catalog#Validate declarations]]
it.effect("refuses retained Feature conflicts before writing any Plan", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const conflict = plan({ id: "other", includes: [tokens({ limit: 1, reset: "day" })] });
    const preview = yield* Deferred.make<(approve: boolean) => void>();
    const pending = yield* Effect.forkChild(
      publishCatalog(
        { ...context, db, catalog: prepareCatalog([plan({ id: "first" }), conflict], "usd") },
        {
          approve: () =>
            new Promise<boolean>((resolve) => {
              Deferred.doneUnsafe(preview, Effect.succeed(resolve));
            }),
        },
      ),
    );
    const decide = yield* Deferred.await(preview);
    const catalog = prepareCatalog([pack], "usd");
    yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    decide(true);
    const failure = yield* Effect.flip(Fiber.join(pending));
    assert.strictEqual(failure._tag, "FeatureConflict");
    const versions = yield* db.all(app.synza_plan_version);
    assert.deepStrictEqual(
      versions.map((v) => v.planId),
      ["pack"],
    );
    const activity = yield* db.all(app.synza_activity_log);
    assert.isEmpty(activity);
  }),
);

// @lat: [[catalog#Choose default Plans]]
it.effect("allows host-specific defaults, a gap, handoff and Group move", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const noDefault = { ...free, default: false };
    const moved = { ...free, group: "second" };
    for (const plans of [[free], [noDefault], [other], [moved, other]]) {
      const catalog = prepareCatalog(plans, "usd");
      const result = yield* publishCatalog({ ...context, db, catalog }, { approve });
      assert.strictEqual(result.status, "complete");
      assert.lengthOf(result.versions, plans.length);
    }
    const versions = yield* db.all(
      app.synza_plan_version.where({ planId: "free" }).orderBy("version"),
    );
    assert.deepStrictEqual(
      versions.map((v) => v.groupId),
      ["base", "second"],
    );
    const activity = yield* db.all(app.synza_activity_log);
    assert.isEmpty(activity);
  }),
);

// @lat: [[catalogPublication#Acceptance boundaries]]
it.effect("rolls back incomplete inclusions but accepts independent paid terms", () =>
  Effect.gen(function* () {
    const db = yield* database;
    let firstWrite = true;
    const failed = beforeInclusion(
      db,
      Effect.suspend(() => {
        if (!firstWrite) return Effect.void;
        firstWrite = false;
        return Effect.fail(new JazzError({ operation: "insert", cause: "inclusion unavailable" }));
      }),
    );
    const trial = feature({ id: "trial", kind: "boolean" });
    const trialPlan = plan({ id: "trial", includes: [trial()] });
    const provider = {
      catalog: {
        mappings: () => Effect.succeed([]),
        publish: () =>
          Effect.succeed({
            choices: pack.prices!.map((price) => ({
              ...price,
              ready: false,
              failure: "failed" as const,
              reason: "Price refused",
            })),
          }),
      },
    };
    const result = yield* publishCatalog(
      { ...context, db: failed, catalog: prepareCatalog([trialPlan, pack], "usd"), provider },
      { approve },
    );
    assert(result.status === "partial");
    const [first, retained] = result.versions;
    assert.deepInclude(first, { planId: trialPlan.id, status: "failed" });
    assert("planVersionId" in retained);
    assert.deepInclude(retained, { planId: pack.id, status: "failed", ready: false });
    const features = yield* db.all(app.synza_feature);
    assert.deepStrictEqual(
      features.map((row) => row.featureId),
      ["credits"],
    );
    const versions = yield* db.all(app.synza_plan_version);
    assert.lengthOf(versions, 1);
    assert.deepInclude(versions[0], { id: retained.planVersionId, planId: pack.id });
    const inclusions = yield* db.all(app.synza_plan_feature);
    assert.lengthOf(inclusions, 1);
    assert.deepInclude(inclusions[0], {
      planVersionId: retained.planVersionId,
      featureId: features[0].id,
      limit: 100n,
    });
    const activity = yield* db.all(app.synza_activity_log);
    assert.isEmpty(activity);
  }),
);

// @lat: [[catalog#Validate declarations]]
it.effect.each(["rival", free.id])("rejects a competing Feature unit for Plan %s", (id) =>
  Effect.gen(function* () {
    const db = yield* database;
    const staged = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const paused = beforeInclusion(
      db,
      Effect.andThen(Deferred.succeed(staged, undefined), Deferred.await(resume)),
    );
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const rival = { ...free, id, includes: [tokens({ limit: 10, reset: "month" })] };
    const competing = prepareCatalog([rival], "usd");
    const first = yield* Effect.forkChild(
      Effect.flip(acceptVersion(paused, app, competing.entries[0], competing.currency)),
    );
    yield* Deferred.await(staged);
    const catalog = prepareCatalog([free], "usd");
    const ready = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    yield* Deferred.succeed(resume, undefined);
    const failure = yield* Fiber.join(first);
    assert(failure._tag === "FeatureConflict");
    assert.strictEqual(failure.featureId, "credits");
    const features = yield* db.all(app.synza_feature);
    assert.lengthOf(features, 1);
    assert.deepInclude(features[0], { featureId: "credits", unit: "credit" });
    const versions = yield* db.all(app.synza_plan_version);
    assert.lengthOf(versions, 1);
    assert.deepInclude(versions[0], { id: ready.planVersionId, planId: free.id });
    const inclusions = yield* db.all(app.synza_plan_feature);
    assert.lengthOf(inclusions, 1);
    assert.deepInclude(inclusions[0], {
      planVersionId: ready.planVersionId,
      featureId: features[0].id,
    });
    const activity = yield* db.all(app.synza_activity_log);
    assert.isEmpty(activity);
  }),
);

// @lat: [[catalogPublication#Verification examples]]
it.effect.each([true, false])(
  "rechecks competing publications with identical terms=%s",
  (identical) =>
    Effect.gen(function* () {
      const staged = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const db = yield* database;
      const paused = beforeInclusion(
        db,
        Effect.andThen(Deferred.succeed(staged, undefined), Deferred.await(resume)),
      );
      const catalog = prepareCatalog([free], "usd");
      const first = yield* Effect.forkChild(
        acceptVersion(paused, app, catalog.entries[0], catalog.currency),
      );
      yield* Deferred.await(staged);
      const competing = prepareCatalog(
        [{ ...free, default: false, group: identical ? free.group : "second" }],
        "usd",
      );
      const winner = yield* acceptVersion(db, app, competing.entries[0], competing.currency);
      yield* Deferred.succeed(resume, undefined);
      const retried = yield* Fiber.join(first);
      const features = yield* db.all(app.synza_feature);
      assert.lengthOf(features, 1);
      const versions = yield* db.all(app.synza_plan_version.orderBy("version"));
      assert.deepStrictEqual(
        versions.map((v) => [v.planId, v.version, v.groupId]),
        identical
          ? [[free.id, 1n, "base"]]
          : [
              [free.id, 1n, "second"],
              [free.id, 2n, "base"],
            ],
      );
      const expected = versions.map((row) => ({
        planVersionId: row.id,
        version: row.version,
        nameChanged: false,
      }));
      assert.deepStrictEqual(winner, expected[0]);
      assert.deepStrictEqual(retried, expected[identical ? 0 : 1]);
      const inclusions = yield* db.all(app.synza_plan_feature);
      assert.strictEqual(features[0].featureId, "credits");
      assert.sameDeepMembers(
        inclusions.map((v) => [v.planVersionId, v.featureId, v.limit, v.resetInterval]),
        versions.map((v) => [v.id, features[0].id, 10n, "month"]),
      );
      const activity = yield* db.all(app.synza_activity_log);
      assert.isEmpty(activity);
    }),
);

// @lat: [[catalogPublication#Verification examples]]
it.effect(
  "reports the captured identity after response loss, even when another host advances the Plan",
  () =>
    Effect.gen(function* () {
      const db = yield* database;
      const lost: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction(body).pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                const retained = yield* db.all(app.synza_plan_version);
                if (retained.length !== 1) return;
                const competing = prepareCatalog([{ ...free, group: "other" }], "usd");
                const second = yield* Effect.orDie(
                  acceptVersion(db, app, competing.entries[0], competing.currency),
                );
                assert.strictEqual(second.version, 2n);
                return yield* new JazzError({
                  operation: "serializableTransaction",
                  cause: "response lost",
                });
              }),
            ),
          ),
      };
      const catalog = prepareCatalog([free], "usd");
      const outcome = yield* publishCatalog({ ...context, db: lost, catalog }, { approve });
      const versions = yield* db.all(app.synza_plan_version.orderBy("version"));
      assert.lengthOf(versions, 2);
      const captured = { planId: free.id, version: 1n, planVersionId: versions[0].id };
      assert.strictEqual(outcome.status, "uncertain");
      assert.deepInclude(outcome.versions[0], { ...captured, status: "uncertain" });
      const next = yield* publishCatalog({ ...context, db, catalog }, { approve });
      assert.strictEqual(next.status, "complete");
      assert.deepInclude(next.versions[0], { ...captured, status: "ready" });
      const activity = yield* db.all(app.synza_activity_log);
      assert.isEmpty(activity);
    }),
);
