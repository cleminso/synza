import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Result } from "effect";
import { type JazzDb, JazzError } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { retainCatalogue } from "#catalog/retention.ts";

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

function beforeActivity(db: JazzDb, gate: Effect.Effect<void, JazzError>): JazzDb {
  return {
    ...db,
    serializableTransaction: (body) =>
      db.serializableTransaction((tx) =>
        body({
          ...tx,
          insert: (table, data, options) => {
            const write = tx.insert(table, data, options);
            return table._table === app.synza_activity_log._table
              ? Effect.andThen(gate, write)
              : write;
          },
        }),
      ),
  };
}

// @lat: [[cataloguePublication#Acceptance boundaries]]
it.effect("retains mixed terms and publishes only the Free version", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const outcomes = yield* retainCatalogue(db, app, [free, pack], "eur");
    const [ready, retained] = outcomes.map(Result.getOrThrow);
    assert.strictEqual(ready.status, "ready");
    assert.strictEqual(retained.status, "retained");
    const [storedFree, storedPack] = yield* db.all(app.synza_plan_version.orderBy("planId"));
    assert.deepInclude(storedFree, {
      id: ready.planVersionId,
      version: 1n,
      prices: null,
      priceCurrency: null,
      groupId: "base",
      isDefault: true,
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
    assert.lengthOf(activity, 1);
    assert.deepInclude(activity[0], {
      kind: "catalog.plan_version_published",
      planVersionId: ready.planVersionId,
    });
    assert.instanceOf(activity[0].recordedAt, Date);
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
    const initial = yield* retainCatalogue(db, app, [pro, pack], "usd");
    const reused = yield* retainCatalogue(db, app, [reordered, pack], "usd");
    assert.deepStrictEqual(reused.map(Result.getOrThrow), initial.map(Result.getOrThrow));
    const [changed] = yield* retainCatalogue(db, app, [pro], "eur");
    assert.deepInclude(Result.getOrThrow(changed), { version: 2n, status: "retained" });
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
it.effect("reuses only the latest version and keeps earlier terms and activity", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const changed = plan({
      ...free,
      includes: [credits({ limit: 20, reset: "month" })],
      prices: undefined,
    });
    for (const declaration of [free, { ...free, name: "Basic" }, changed, free, free]) {
      const [outcome] = yield* retainCatalogue(db, app, [declaration], "usd");
      Result.getOrThrow(outcome);
    }
    const versions = yield* db.all(app.synza_plan_version.orderBy("version"));
    assert.deepStrictEqual(
      versions.map((v) => v.version),
      [1n, 2n, 3n],
    );
    const activity = yield* db.all(app.synza_activity_log);
    assert.sameMembers(
      activity.map((a) => a.planVersionId),
      versions.map((v) => v.id),
    );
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
    yield* retainCatalogue(db, app, [pack], "usd");
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const conflict = plan({ id: "other", includes: [tokens({ limit: 1, reset: "day" })] });
    const failure = yield* Effect.flip(
      retainCatalogue(db, app, [plan({ id: "first" }), conflict], "usd"),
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
it.effect(
  "allows host-specific defaults, a gap, handoff and Group move but rejects ambiguity",
  () =>
    Effect.gen(function* () {
      const db = yield* database;
      const error = yield* Effect.flip(retainCatalogue(db, app, [free, other], "usd"));
      assert.strictEqual(error._tag, "InvalidCatalogue");
      assert.isEmpty(yield* db.all(app.synza_plan_version));
      const noDefault = { ...free, default: false };
      const moved = { ...free, group: "second" };
      for (const plans of [[free], [other], [noDefault], [noDefault, other], [moved, other]]) {
        const outcomes = yield* retainCatalogue(db, app, plans, "usd");
        assert.deepStrictEqual(
          outcomes.map((result) => Result.getOrThrow(result).status),
          plans.map(() => "ready"),
        );
      }
      const versions = yield* db.all(
        app.synza_plan_version.where({ planId: "free" }).orderBy("version"),
      );
      assert.deepStrictEqual(
        versions.map((v) => [v.groupId, v.isDefault]),
        [
          ["base", true],
          ["base", false],
          ["second", true],
        ],
      );
      assert.lengthOf(yield* db.all(app.synza_activity_log), 4);
    }),
);

// @lat: [[storage#Activity acceptance]]
it.effect("rolls back Free terms on activity failure but accepts independent paid terms", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const failed = beforeActivity(
      db,
      Effect.fail(new JazzError({ operation: "insert", cause: "activity unavailable" })),
    );
    const trial = feature({ id: "trial", kind: "boolean" });
    const trialPlan = plan({ id: "trial", includes: [trial()] });
    const [first, second] = yield* retainCatalogue(failed, app, [trialPlan, pack], "usd");
    assert.isTrue(Result.isFailure(first));
    const retained = Result.getOrThrow(second);
    assert.deepInclude(retained, { planId: pack.id, status: "retained" });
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
    const paused = beforeActivity(
      db,
      Effect.andThen(Deferred.succeed(staged, undefined), Deferred.await(resume)),
    );
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const rival = { ...free, id, includes: [tokens({ limit: 10, reset: "month" })] };
    const first = yield* Effect.forkChild(retainCatalogue(paused, app, [rival], "usd"));
    yield* Deferred.await(staged);
    const [winner] = yield* retainCatalogue(db, app, [free], "usd");
    yield* Deferred.succeed(resume, undefined);
    const [loser] = yield* Fiber.join(first);
    const ready = Result.getOrThrow(winner);
    assert.deepInclude(ready, { planId: free.id, status: "ready" });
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
    const activity = yield* db.all(app.synza_activity_log);
    assert.deepStrictEqual(
      activity.map((row) => row.planVersionId),
      [ready.planVersionId],
    );
  }),
);

// @lat: [[cataloguePublication#Verification examples]]
it.effect.each([true, false])(
  "rechecks competing publications when the winner has default=%s",
  (isDefault) =>
    Effect.gen(function* () {
      const staged = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const db = yield* database;
      const paused = beforeActivity(
        db,
        Effect.andThen(Deferred.succeed(staged, undefined), Deferred.await(resume)),
      );
      const first = yield* Effect.forkChild(retainCatalogue(paused, app, [free], "usd"));
      yield* Deferred.await(staged);
      const [winner] = yield* retainCatalogue(db, app, [{ ...free, default: isDefault }], "usd");
      yield* Deferred.succeed(resume, undefined);
      const [retried] = yield* Fiber.join(first);
      assert.lengthOf(yield* db.all(app.synza_feature), 1);
      const versions = yield* db.all(app.synza_plan_version.orderBy("version"));
      assert.deepStrictEqual(
        versions.map((v) => [v.planId, v.version, v.isDefault]),
        isDefault
          ? [[free.id, 1n, true]]
          : [
              [free.id, 1n, false],
              [free.id, 2n, true],
            ],
      );
      const expected = versions.map((row) => ({
        planId: row.planId,
        planVersionId: row.id,
        version: row.version,
        status: "ready",
      }));
      assert.deepStrictEqual(Result.getOrThrow(winner), expected[0]);
      assert.deepStrictEqual(Result.getOrThrow(retried), expected[isDefault ? 0 : 1]);
      const ids = versions.map((v) => v.id);
      assert.sameMembers(
        (yield* db.all(app.synza_plan_feature)).map((v) => v.planVersionId),
        ids,
      );
      assert.sameMembers(
        (yield* db.all(app.synza_activity_log)).map((v) => v.planVersionId),
        ids,
      );
    }),
);

// @lat: [[cataloguePublication#Verification examples]]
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
                if ((yield* db.all(app.synza_activity_log)).length !== 1) return;
                const [second] = yield* Effect.orDie(
                  retainCatalogue(db, app, [{ ...free, default: false }], "usd"),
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
      const [outcome] = yield* retainCatalogue(lost, app, [free], "usd");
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
      const [next] = yield* retainCatalogue(db, app, [free], "usd");
      assert.strictEqual(Result.getOrThrow(next).version, 3n);
      assert.lengthOf(yield* db.all(app.synza_activity_log), 3);
    }),
);
