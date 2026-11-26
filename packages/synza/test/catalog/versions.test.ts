import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";
import { CatalogReadinessError, feature, plan } from "../../src/catalog/catalog.model.ts";
import {
  acceptReadyVersions,
  currentReadyVersions,
  retainCatalogVersions,
} from "../../src/catalog/catalog.service.ts";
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
