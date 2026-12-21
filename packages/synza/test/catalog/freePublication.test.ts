import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";

import { feature, plan } from "synza/catalog";

import { publishCatalog } from "#catalog/publication.ts";
import { retainCatalog } from "#catalog/retention.ts";
import { prepareCatalog } from "#catalog/versions.ts";

import { free } from "../customer/free.ts";
import { app, database } from "../jazz/memory.ts";

const context = Effect.gen(function* () {
  const db = yield* database;
  return {
    db,
    tables: app,
    destination: "test",
    provider: {
      catalog: {
        mappings: () => Effect.die("Free Plans need no mappings"),
        publish: () => Effect.die("Free Plans need no provider publication"),
      },
    },
    storage: { type: "memory", appId: "test" },
  };
});
const approve = () => true;

// @lat: [[publishCatalog#Publish offers]]
it.effect("publishes and reuses approved Free terms without provider calls", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    const catalog = prepareCatalog([free], "usd");
    const result = yield* publishCatalog({ ...ctx, catalog }, { approve });
    const [stored] = yield* ctx.db.all(app.synza_plan_version.where({ planId: free.id }));
    assert.deepStrictEqual(result, {
      status: "complete",
      versions: [
        {
          planId: free.id,
          planVersionId: stored.id,
          version: 1n,
          status: "ready",
          ready: true,
          choices: [],
        },
      ],
    });
    const reused = yield* publishCatalog(
      { ...ctx, catalog },
      {
        approve: (preview) => {
          assert.deepInclude(preview.plans[0], {
            change: "reuse",
            ready: true,
            retainedVersion: 1n,
          });
          return true;
        },
      },
    );
    assert.deepStrictEqual(reused, result);
    const activity = yield* ctx.db.all(app.synza_activity_log);
    assert.isEmpty(activity);
  }),
);

// @lat: [[catalog#Validate declarations]]
it.effect("identifies the Plan, Feature and conflicting unit without overwriting terms", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    yield* retainCatalog(ctx.db, app, prepareCatalog([free], "usd"));
    const [retained] = yield* ctx.db.all(app.synza_feature);
    assert.deepInclude(retained, { featureId: "credits", kind: "metered", unit: "credit" });
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const other = plan({ id: "other", includes: [tokens({ limit: 1, reset: "day" })] });
    const result = yield* publishCatalog(
      { ...ctx, catalog: prepareCatalog([other], "usd") },
      { approve },
    );
    assert(result.status === "refused");
    const [reason] = result.refusals;
    assert.include(reason, other.id);
    assert.include(reason, "credits");
    assert.include(reason, "unit");
    assert.match(reason, /\bcredit\b/);
    const features = yield* ctx.db.all(app.synza_feature);
    assert.deepStrictEqual(features, [retained]);
    const versions = yield* ctx.db.all(app.synza_plan_version);
    assert.lengthOf(versions, 1);
  }),
);

// @lat: [[publishCatalog#Before push]]
it.effect("rechecks retained Features after approval without accepting conflicting terms", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const other = plan({ id: "other", includes: [tokens({ limit: 1, reset: "day" })] });
    const preview = yield* Deferred.make<(approve: boolean) => void>();
    const pending = yield* Effect.forkChild(
      publishCatalog(
        { ...ctx, catalog: prepareCatalog([other], "usd") },
        {
          approve: () =>
            new Promise<boolean>((resolve) => {
              Deferred.doneUnsafe(preview, Effect.succeed(resolve));
            }),
        },
      ),
    );
    const decide = yield* Deferred.await(preview);
    yield* retainCatalog(ctx.db, app, prepareCatalog([free], "usd"));
    decide(true);
    const error = yield* Effect.flip(Fiber.join(pending));
    assert(error._tag === "FeatureConflict");
    assert.deepInclude(error, { featureId: "credits", field: "unit", retainedValue: "credit" });
    assert.match(error.message, /new Feature ID/);
    const versions = yield* ctx.db.all(app.synza_plan_version);
    assert.deepStrictEqual(
      versions.map((row) => row.planId),
      ["free"],
    );
  }),
);
