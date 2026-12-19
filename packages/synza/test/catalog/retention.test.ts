import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Result } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { retainCatalog } from "#catalog/retention.ts";
import { prepareCatalog } from "#catalog/versions.ts";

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
    const outcomes = yield* retainCatalog(db, app, prepareCatalog([free, pack], "eur"));
    const [ready, retained] = outcomes.map(Result.getOrThrow);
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
    const initial = yield* retainCatalog(db, app, prepareCatalog([pro, pack], "usd"));
    const reused = yield* retainCatalog(db, app, prepareCatalog([reordered, pack], "usd"));
    assert.deepStrictEqual(reused.map(Result.getOrThrow), initial.map(Result.getOrThrow));
    const [changed] = yield* retainCatalog(db, app, prepareCatalog([pro], "eur"));
    assert.strictEqual(Result.getOrThrow(changed).version, 2n);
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
    assert.isEmpty(yield* db.all(app.synza_activity_log));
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
      const [outcome] = yield* retainCatalog(db, app, prepareCatalog([declaration], "usd"));
      numbers.push(Result.getOrThrow(outcome).version);
    }
    assert.deepStrictEqual(numbers, [1n, 1n, 2n, 1n, 3n]);
    const versions = yield* db.all(app.synza_plan_version.orderBy("version"));
    assert.deepStrictEqual(
      versions.map((v) => v.version),
      [1n, 2n, 3n],
    );
    assert.isEmpty(yield* db.all(app.synza_activity_log));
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
    yield* retainCatalog(db, app, prepareCatalog([pack], "usd"));
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const conflict = plan({ id: "other", includes: [tokens({ limit: 1, reset: "day" })] });
    const failure = yield* Effect.flip(
      retainCatalog(db, app, prepareCatalog([plan({ id: "first" }), conflict], "usd")),
    );
    assert.strictEqual(failure._tag, "FeatureConflict");
    assert.deepStrictEqual(
      (yield* db.all(app.synza_plan_version)).map((v) => v.planId),
      ["pack"],
    );
    assert.isEmpty(yield* db.all(app.synza_activity_log));
  }),
);

// @lat: [[catalog#Choose default Plans]]
it.effect("allows host-specific defaults, a gap, handoff and Group move", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const noDefault = { ...free, default: false };
    const moved = { ...free, group: "second" };
    for (const plans of [[free], [other], [noDefault], [noDefault, other], [moved, other]]) {
      const outcomes = yield* retainCatalog(db, app, prepareCatalog(plans, "usd"));
      assert.lengthOf(outcomes, plans.length);
      outcomes.forEach(Result.getOrThrow);
    }
    const versions = yield* db.all(
      app.synza_plan_version.where({ planId: "free" }).orderBy("version"),
    );
    assert.deepStrictEqual(
      versions.map((v) => v.groupId),
      ["base", "second"],
    );
    assert.isEmpty(yield* db.all(app.synza_activity_log));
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
    const [first, second] = yield* retainCatalog(
      failed,
      app,
      prepareCatalog([trialPlan, pack], "usd"),
    );
    assert.isTrue(Result.isFailure(first));
    const retained = Result.getOrThrow(second);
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
    assert.isEmpty(yield* db.all(app.synza_activity_log));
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
    const first = yield* Effect.forkChild(
      retainCatalog(paused, app, prepareCatalog([rival], "usd")),
    );
    yield* Deferred.await(staged);
    const [winner] = yield* retainCatalog(db, app, prepareCatalog([free], "usd"));
    yield* Deferred.succeed(resume, undefined);
    const [loser] = yield* Fiber.join(first);
    const ready = Result.getOrThrow(winner);
    const failure = Result.getOrThrow(Result.flip(loser));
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
    assert.isEmpty(yield* db.all(app.synza_activity_log));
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
      const first = yield* Effect.forkChild(
        retainCatalog(paused, app, prepareCatalog([free], "usd")),
      );
      yield* Deferred.await(staged);
      const [winner] = yield* retainCatalog(
        db,
        app,
        prepareCatalog(
          [{ ...free, default: false, group: identical ? free.group : "second" }],
          "usd",
        ),
      );
      yield* Deferred.succeed(resume, undefined);
      const [retried] = yield* Fiber.join(first);
      assert.lengthOf(yield* db.all(app.synza_feature), 1);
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
      assert.deepStrictEqual(Result.getOrThrow(winner), expected[0]);
      assert.deepStrictEqual(Result.getOrThrow(retried), expected[identical ? 0 : 1]);
      const ids = versions.map((v) => v.id);
      assert.sameMembers(
        (yield* db.all(app.synza_plan_feature)).map((v) => v.planVersionId),
        ids,
      );
      assert.isEmpty(yield* db.all(app.synza_activity_log));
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
                if ((yield* db.all(app.synza_plan_version)).length !== 1) return;
                const [second] = yield* Effect.orDie(
                  retainCatalog(db, app, prepareCatalog([{ ...free, group: "other" }], "usd")),
                );
                assert.strictEqual(Result.getOrThrow(second).version, 2n);
                return yield* new JazzError({
                  operation: "serializableTransaction",
                  cause: "response lost",
                });
              }),
            ),
          ),
      };
      const [outcome] = yield* retainCatalog(lost, app, prepareCatalog([free], "usd"));
      const versions = yield* db.all(app.synza_plan_version.orderBy("version"));
      assert.lengthOf(versions, 2);
      assert.isTrue(Result.isFailure(outcome));
      if (Result.isFailure(outcome)) {
        assert.deepInclude(outcome.failure, {
          _tag: "UncertainRetention",
          planId: free.id,
          version: 1n,
          planVersionId: versions[0].id,
        });
      }
      const [next] = yield* retainCatalog(db, app, prepareCatalog([free], "usd"));
      assert.strictEqual(Result.getOrThrow(next).planVersionId, versions[0].id);
      assert.isEmpty(yield* db.all(app.synza_activity_log));
    }),
);
