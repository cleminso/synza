import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Redacted } from "effect";
import { JazzError } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";
import { publicationChoices, publicationFailure } from "synza/provider";

import { MappingConflict } from "#catalog/mappings.ts";
import { publishCatalog } from "#catalog/publication.ts";
import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";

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

// @lat: [[catalogPublication#Continuation and concurrency]]
it.effect("rejects unrelated mappings and preserves confirmed choices and lost verdicts", () =>
  Effect.gen(function* () {
    const monthly = { interval: "month", intervalCount: 1, amountCents: "500" } as const;
    const quarterly = { ...monthly, intervalCount: 3, amountCents: "1200" };
    const choices = [
      { ...monthly, ready: true },
      { ...quarterly, ready: "unknown", failure: "uncertain", reason: "lost response" },
    ] as const;
    const conflict = yield* Effect.flip(
      publicationChoices("version", choices, [quarterly, { interval: "month", intervalCount: 2 }]),
    );
    assert.deepInclude(conflict, { planVersionId: "version", field: "billing cycle month/2" });
    assert.deepStrictEqual(yield* publicationChoices("version", choices, [quarterly]), [
      { ...monthly, ready: true },
      { ...quarterly, ready: true, failure: "uncertain", reason: "lost response" },
    ]);
  }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it("distinguishes an unknown provider outcome from a rejected choice", () => {
  const cause = Redacted.make("private");
  for (const _tag of ["PublicationUnknown", "ResourceInvalid"] as const) {
    const result = publicationFailure({ _tag, reason: "check price", cause });
    assert.strictEqual(result.failure, _tag === "PublicationUnknown" ? "uncertain" : "failed");
    assert.strictEqual(result.reason, "check price");
    assert.strictEqual(result.cause, cause);
  }
});

// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect("does not report a paid choice ready without mapping evidence", () =>
  Effect.gen(function* () {
    const ctx = yield* context;
    const paid = plan({ id: "paid", prices: [{ amount: 1 }] });
    const provider = {
      catalog: {
        mappings: () => Effect.succeed([]),
        publish: (...args: unknown[]) => {
          assert.lengthOf(args, 1);
          assert.deepInclude(args[0], { planId: paid.id, name: paid.id, prices: paid.prices });
          return Effect.succeed({ choices: [] });
        },
      },
    };
    const result = yield* publishCatalog(
      { ...ctx, catalog: prepareCatalog([paid], "usd"), provider },
      { approve },
    );
    assert.strictEqual(result.status, "partial");
    assert.deepInclude(result.versions[0], { status: "failed", ready: "unknown" });
    assert.deepStrictEqual(
      result.versions[0].choices.map((c) => [c.interval, c.ready]),
      [["once", "unknown"]],
    );
  }),
);

// @lat: [[publishCatalog#Handle partial results and retry]]
it.effect.each(["conflict", "offline"] as const)(
  "does not report success after a required mapping check fails: %s",
  (fault) =>
    Effect.gen(function* () {
      const ctx = yield* context;
      const catalog = prepareCatalog([plan({ id: "pack", prices: [{ amount: 1 }] })], "usd");
      const versionId = yield* acceptVersion(ctx.db, app, catalog.entries[0], catalog.currency);
      const provider = {
        catalog: {
          mappings: () => Effect.succeed([{ interval: "once", priceId: "accepted" }] as const),
          publish: () =>
            Effect.fail(
              fault === "conflict"
                ? new MappingConflict({
                    planVersionId: versionId.planVersionId,
                    field: "duplicate cycle",
                  })
                : new JazzError({ operation: "all", cause: "offline" }),
            ),
        },
      };
      const result = yield* publishCatalog({ ...ctx, catalog, provider }, { approve });
      assert.strictEqual(result.status, fault === "conflict" ? "partial" : "uncertain");
      const [version] = result.versions;
      assert.strictEqual(version.status, fault === "conflict" ? "failed" : "uncertain");
      assert.strictEqual(version.choices[0].ready, fault === "conflict" ? "unknown" : true);
      if (fault === "offline") {
        assert("cause" in version && Redacted.isRedacted(version.cause));
        assert.deepInclude(Redacted.value(version.cause), { operation: "all", cause: "offline" });
      }
    }),
);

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
          assert.notProperty(preview.plans[0], "planVersionId");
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
    yield* publishCatalog({ ...ctx, catalog: prepareCatalog([free], "usd") }, { approve });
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
    yield* publishCatalog({ ...ctx, catalog: prepareCatalog([free], "usd") }, { approve });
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
