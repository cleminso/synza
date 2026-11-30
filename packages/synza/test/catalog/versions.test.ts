import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, type JazzDb } from "jazz-tools/effect";

import {
  CatalogReadinessError,
  CatalogValidationError,
  feature,
  plan,
} from "#catalog/catalog.model.ts";
import {
  acceptReadyVersions,
  currentReadyVersions,
  evaluateCatalog,
  retainCatalogVersions,
} from "#catalog/catalog.service.ts";

import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

const openCatalog = Effect.fnUntraced(function* () {
  const backend = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (owned) => Effect.promise(() => owned.close()),
  );
  yield* Effect.promise(() => backend.ready());
  return Jazz.fromDb(backend.db);
});

const noPaidEvidence = () =>
  Effect.die(new Error("Free publication must not request payment evidence."));

const catalogState = Effect.fnUntraced(function* (db: JazzDb) {
  return {
    features: yield* db.all(app.synza_features.orderBy("id")),
    products: yield* db.all(app.synza_products.orderBy("id")),
    inclusions: yield* db.all(app.synza_product_features.orderBy("id")),
  };
});

describe("Read-only catalog evaluation", () => {
  it.live("uses retention validation and paid currency and tax defaults", () =>
    Effect.gen(function* () {
      const db = yield* openCatalog();
      const paid = plan({ id: "pro", includes: [], price: { amount: 19, interval: "month" } });
      const before = yield* catalogState(db);
      assert.deepStrictEqual(yield* evaluateCatalog(db, app, { plans: [] }), []);
      for (const options of [
        { plans: [paid] },
        { plans: [paid], taxTreatment: "exclusive" as const, currency: "invalid" as "usd" },
        { plans: [paid, paid], taxTreatment: "exclusive" as const },
        {
          plans: [
            plan({ id: "first", group: "main", isDefault: true, includes: [] }),
            plan({ id: "second", group: "main", isDefault: true, includes: [] }),
          ],
        },
      ]) {
        const error = yield* Effect.flip(evaluateCatalog(db, app, options));
        assert(error instanceof CatalogValidationError);
      }
      assert.deepStrictEqual(yield* catalogState(db), before);
      const options = { plans: [paid], taxTreatment: "exclusive" as const };
      const retained = yield* retainCatalogVersions(db, app, options);
      assert.strictEqual((yield* evaluateCatalog(db, app, options))[0]!.versionId, retained[0]!.id);
      for (const changed of [
        { ...options, currency: "eur" as const },
        { ...options, taxTreatment: "inclusive" as const },
      ]) {
        const evaluated = yield* evaluateCatalog(db, app, changed);
        assert.strictEqual(evaluated[0]!.action, "createVersion");
        assert.strictEqual(evaluated[0]!.version, 2n);
        assert.isNull(evaluated[0]!.versionId);
      }
    }),
  );

  it.live("re-evaluates retention after a preview becomes stale", () =>
    Effect.gen(function* () {
      const db = yield* openCatalog();
      const options = { plans: [plan({ id: "free", includes: [] })] };
      const preview = yield* evaluateCatalog(db, app, options);
      assert.strictEqual(preview[0]!.action, "createVersion");
      const first = yield* retainCatalogVersions(db, app, options);
      const repeated = yield* retainCatalogVersions(db, app, options);
      assert.deepStrictEqual(repeated, first);
      assert.lengthOf(yield* db.all(app.synza_products), 1);
    }),
  );

  it.live("proposes versions in an empty store without retaining Features or versions", () =>
    Effect.gen(function* () {
      const db = yield* openCatalog();
      const exports = feature({ id: "exports", kind: "boolean" });
      const before = yield* catalogState(db);
      const result = yield* evaluateCatalog(db, app, {
        plans: [
          plan({ id: "pro", includes: [exports()], price: { amount: 19, interval: "month" } }),
        ],
        taxTreatment: "exclusive",
      });
      assert.deepStrictEqual(result, [
        {
          planId: "pro",
          version: 1n,
          versionId: null,
          action: "createVersion",
          publishedAt: null,
          paid: true,
        },
      ]);
      assert.deepStrictEqual(yield* catalogState(db), before);
    }),
  );

  it.live("keeps ready versions and previews renames without changing display metadata", () =>
    Effect.gen(function* () {
      const db = yield* openCatalog();
      const original = plan({ id: "free", name: "Original", includes: [] });
      const retained = yield* retainCatalogVersions(db, app, { plans: [original] });
      yield* acceptReadyVersions(db, app, retained, noPaidEvidence);
      const before = yield* catalogState(db);
      const kept = yield* evaluateCatalog(db, app, { plans: [original] });
      assert.deepStrictEqual(kept, [
        {
          planId: "free",
          version: 1n,
          versionId: retained[0]!.id,
          action: "keep",
          publishedAt: before.products[0]!.publishedAt,
          paid: false,
        },
      ]);
      const renamed = yield* evaluateCatalog(db, app, {
        plans: [plan({ id: "free", name: "Renamed", includes: [] })],
      });
      assert.deepStrictEqual(renamed, [{ ...kept[0]!, action: "rename" }]);
      assert.deepStrictEqual(yield* catalogState(db), before);
    }),
  );

  it.live("keeps an unready version but proposes changed commercial and inclusion terms", () =>
    Effect.gen(function* () {
      const db = yield* openCatalog();
      const messages = feature({ id: "messages", kind: "metered", unit: "message" });
      const exports = feature({ id: "exports", kind: "boolean" });
      const original = plan({ id: "pro", includes: [messages({ limit: 10, reset: "month" })] });
      const retained = yield* retainCatalogVersions(db, app, { plans: [original] });
      const before = yield* catalogState(db);
      const kept = yield* evaluateCatalog(db, app, { plans: [original] });
      assert.deepStrictEqual(kept, [
        {
          planId: "pro",
          version: 1n,
          versionId: retained[0]!.id,
          action: "keep",
          publishedAt: null,
          paid: false,
        },
      ]);
      for (const declaration of [
        plan({ id: "pro", group: "main", includes: original.includes }),
        plan({ id: "pro", includes: [messages({ limit: 20, reset: "month" })] }),
        plan({ id: "pro", includes: [...original.includes, exports()] }),
        plan({ id: "pro", includes: [] }),
      ]) {
        assert.deepStrictEqual(yield* evaluateCatalog(db, app, { plans: [declaration] }), [
          {
            planId: "pro",
            version: 2n,
            versionId: null,
            action: "createVersion",
            publishedAt: null,
            paid: false,
          },
        ]);
      }
      assert.deepStrictEqual(yield* catalogState(db), before);
    }),
  );

  it.live("rejects retained Feature conflicts without writing earlier new Features", () =>
    Effect.gen(function* () {
      const db = yield* openCatalog();
      const exports = feature({ id: "exports", kind: "boolean" });
      yield* retainCatalogVersions(db, app, {
        plans: [plan({ id: "free", includes: [exports()] })],
      });
      const before = yield* catalogState(db);
      const conflict = feature({ id: "exports", kind: "metered", unit: "export" });
      const fresh = feature({ id: "fresh", kind: "boolean" });
      const error = yield* Effect.flip(
        evaluateCatalog(db, app, {
          plans: [plan({ id: "other", includes: [fresh(), conflict({ limit: 1, reset: "day" })] })],
        }),
      );
      assert(error instanceof CatalogValidationError);
      assert.deepStrictEqual(yield* catalogState(db), before);
    }),
  );
});

describe("Retained catalog versions", () => {
  // @lat: [[catalog#Version publication]]
  it.live(
    "retains identity for reordered inclusions and name changes, but versions changed terms",
    () =>
      Effect.gen(function* () {
        const db = yield* openCatalog();
        const messages = feature({ id: "messages", kind: "metered", unit: "message" });
        const exports = feature({ id: "exports", kind: "boolean" });
        const first = yield* retainCatalogVersions(db, app, {
          plans: [
            plan({
              id: "free",
              name: "Original",
              includes: [messages({ limit: 10, reset: "month" }), exports()],
            }),
          ],
        });
        const renamed = yield* retainCatalogVersions(db, app, {
          plans: [
            plan({
              id: "free",
              name: "Renamed",
              includes: [exports(), messages({ limit: 10, reset: "month" })],
            }),
          ],
        });
        assert.deepStrictEqual(renamed, first);
        const original = yield* db.all(app.synza_products);
        assert.lengthOf(original, 1);
        assert.strictEqual(original[0]!.name, "Renamed");
        assert.isNull(original[0]!.publishedAt);

        const changed = yield* retainCatalogVersions(db, app, {
          plans: [
            plan({ id: "free", includes: [messages({ limit: 20, reset: "month" }), exports()] }),
          ],
        });
        assert.notStrictEqual(changed[0]!.id, first[0]!.id);
        assert.strictEqual(changed[0]!.version, first[0]!.version + 1n);
        const oldTerms = yield* db.all(
          app.synza_product_features.where({ planVersionId: first[0]!.id }),
        );
        assert.strictEqual(oldTerms.find((term) => term.limit !== null)!.limit, 10n);
        assert.lengthOf(yield* db.all(app.synza_products), 2);
      }),
  );

  // @lat: [[catalog#Purchase version selection]]
  it.live("keeps the highest ready version current when older publication completes later", () =>
    Effect.gen(function* () {
      const db = yield* openCatalog();
      const messages = feature({ id: "messages", kind: "metered", unit: "message" });
      const versions = [];
      for (const limit of [10, 20, 30]) {
        versions.push(
          ...(yield* retainCatalogVersions(db, app, {
            plans: [plan({ id: "free", includes: [messages({ limit, reset: "month" })] })],
          })),
        );
      }
      yield* acceptReadyVersions(db, app, [versions[0]!], noPaidEvidence);
      assert.deepStrictEqual(
        (yield* currentReadyVersions(db, app)).map((row) => row.id),
        [versions[0]!.id],
      );
      yield* acceptReadyVersions(db, app, [versions[2]!], noPaidEvidence);
      yield* acceptReadyVersions(db, app, [versions[1]!], noPaidEvidence);
      assert.deepStrictEqual(
        (yield* currentReadyVersions(db, app)).map((row) => row.id),
        [versions[2]!.id],
      );
      assert.lengthOf(yield* db.all(app.synza_products), 3);
    }),
  );

  // @lat: [[catalog#Groups and defaults]]
  // @lat: [[storage#Jazz transaction acceptance]]
  it.live("rejects conflicting default readiness without changing the accepted catalog", () =>
    Effect.gen(function* () {
      const db = yield* openCatalog();
      const source = yield* retainCatalogVersions(db, app, {
        plans: [plan({ id: "first", group: "main", isDefault: true, includes: [] })],
      });
      yield* acceptReadyVersions(db, app, source, noPaidEvidence);
      const target = yield* retainCatalogVersions(db, app, {
        plans: [plan({ id: "second", group: "main", isDefault: true, includes: [] })],
      });
      const before = yield* db.all(app.synza_products.orderBy("id"));
      const error = yield* Effect.flip(acceptReadyVersions(db, app, target, noPaidEvidence));
      assert(error instanceof CatalogReadinessError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* db.all(app.synza_products.orderBy("id")), before);
      assert.deepStrictEqual(
        (yield* currentReadyVersions(db, app)).map((row) => row.id),
        [source[0]!.id],
      );
    }),
  );
});
