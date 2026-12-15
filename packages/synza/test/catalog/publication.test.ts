import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Result, Schema } from "effect";

import { feature, plan } from "synza/catalog";

import { publishCatalog } from "#catalog/publication.ts";
import { retainCatalog } from "#catalog/retention.ts";

import { free } from "../customer/free.ts";
import { app, database } from "../jazz/memory.ts";

const context = Effect.gen(function* () {
  const db = yield* database;
  return {
    db,
    tables: app,
    destination: "none",
    storage: { type: "memory", appId: "test" },
  };
});
const approve = () => true;

// @lat: [[boundaries#Failures and diagnostics]]
it.effect("preserves a declaration defect instead of reporting invalid terms", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    const schemaDefect = yield* Effect.flip(Schema.decodeUnknownEffect(Schema.String)(42));
    for (const defect of [new TypeError("broken declaration"), schemaDefect]) {
      const broken = {
        ...free,
        get id(): string {
          throw defect;
        },
      };
      const exit = yield* Effect.exit(publishCatalog(ctx, [broken], "usd", { approve }));
      assert.strictEqual(Result.getOrThrow(Exit.findDefect(exit)), defect);
    }
    assert.isEmpty(yield* ctx.db.all(app.synza_plan_version));
  }),
);

// @lat: [[stripe#Configuration and preview]]
it.effect("refuses a mixed catalog without a provider before publishing the Free Plan", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    const pack = plan({ id: "pack", prices: [{ amount: 1 }] });
    const result = yield* publishCatalog(ctx, [free, pack], "usd", { approve });
    assert(result.status === "refused");
    const [reason] = result.refusals;
    assert.include(reason, pack.id);
    assert.match(reason, /provider/i);
    const versions = yield* ctx.db.all(app.synza_plan_version);
    const activity = yield* ctx.db.all(app.synza_activity_log);
    assert.isEmpty(versions);
    assert.isEmpty(activity);
  }),
);

// @lat: [[publishCatalog#Publish offers]]
it.effect("publishes and reuses approved Free terms without a provider", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    const result = yield* publishCatalog(ctx, [free], "usd", { approve });
    const [stored] = yield* ctx.db.all(app.synza_plan_version.where({ planId: free.id }));
    assert.deepStrictEqual(result, {
      status: "complete",
      versions: [
        { planId: free.id, planVersionId: stored.id, version: 1n, status: "ready", ready: true },
      ],
    });
    const reused = yield* publishCatalog(ctx, [free], "usd", {
      approve: (preview) => {
        assert.deepInclude(preview.plans[0], {
          change: "reuse",
          ready: true,
          selectableVersion: 1n,
        });
        return true;
      },
    });
    assert.deepStrictEqual(reused, result);
    const activity = yield* ctx.db.all(app.synza_activity_log);
    assert.lengthOf(activity, 1);
  }),
);

// @lat: [[catalog#Validate declarations]]
it.effect("identifies the Plan, Feature and conflicting unit without overwriting terms", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    yield* retainCatalog(ctx.db, app, [free], "usd");
    const [retained] = yield* ctx.db.all(app.synza_feature);
    assert.deepInclude(retained, { featureId: "credits", kind: "metered", unit: "credit" });
    const duplicate = yield* Effect.flip(publishCatalog(ctx, [free, free], "usd", { approve }));
    assert.match(duplicate.message, /Duplicate Plan: free/);
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const other = plan({ id: "other", includes: [tokens({ limit: 1, reset: "day" })] });
    const invalid = yield* Effect.flip(publishCatalog(ctx, [free, other], "usd", { approve }));
    assert.deepInclude(invalid, {
      _tag: "FeatureConflict",
      planId: "other",
      featureId: "credits",
      field: "unit",
      retainedValue: "credit",
    });
    assert.match(invalid.message, /other.*credits.*unit.*credit/);
    const result = yield* publishCatalog(ctx, [other], "usd", { approve });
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

// @lat: [[stripe#Configuration and preview]]
it.effect("rechecks retained Features after approval without accepting conflicting terms", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const other = plan({ id: "other", includes: [tokens({ limit: 1, reset: "day" })] });
    const preview = yield* Deferred.make<(approve: boolean) => void>();
    const pending = yield* Effect.forkChild(
      publishCatalog(ctx, [other], "usd", {
        approve: () =>
          new Promise<boolean>((resolve) => {
            Deferred.doneUnsafe(preview, Effect.succeed(resolve));
          }),
      }),
    );
    const decide = yield* Deferred.await(preview);
    yield* retainCatalog(ctx.db, app, [free], "usd");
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
