import { assert, it } from "@effect/vitest";
import { Effect, Option, Result } from "effect";
import { JazzError } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { retainCatalog } from "#catalog/retention.ts";
import { selectFreeDefaults, selectOffer } from "#catalog/selection.ts";
import type { BillingChoice } from "#catalog/versions.ts";
import { prepareCatalog } from "#catalog/versions.ts";

import { app, database } from "../jazz/memory.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const free = plan({
  id: "free",
  default: true,
  group: "base",
  includes: [credits({ limit: 10, reset: "month" })],
});
const month = { interval: "month", intervalCount: 1 } as const;
const quarter = { interval: "month", intervalCount: 3 } as const;
const year = { interval: "year", intervalCount: 1 } as const;
const noMappings = () => Effect.die("Unexpected mapping read");
const evidence =
  (accepted: ReadonlyMap<string, readonly BillingChoice[]>) => (_tx: unknown, id: string) =>
    Effect.succeed((accepted.get(id) ?? []).map((choice) => ({ ...choice, priceId: id })));
const pro = plan({
  id: "pro",
  prices: [
    { ...month, amount: 1 },
    { ...quarter, amount: 3 },
    { ...year, amount: 10 },
  ],
  includes: free.includes,
});

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
it.effect("selects the host's exact terms in shared history without publishing changes", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const moved = { ...free, group: "other" };
    const tokens = feature({ id: "credits", kind: "metered", unit: "token" });
    const incompatible = { ...free, includes: [tokens({ limit: 10, reset: "month" })] };
    const [first] = yield* retainCatalog(db, app, prepareCatalog([free], "usd"));
    const [second] = yield* retainCatalog(db, app, prepareCatalog([moved], "usd"));
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        for (const [declaration, result] of [
          [free, first],
          [moved, second],
        ] as const) {
          const offer = yield* selectOffer(
            tx,
            app,
            prepareCatalog([declaration], "usd"),
            free.id,
            noMappings,
          );
          assert.strictEqual(
            Option.getOrThrow(offer).planVersion.id,
            Result.getOrThrow(result).planVersionId,
          );
        }
        const ordinary = { ...free, default: false };
        const ordinaryCatalog = prepareCatalog([ordinary], "usd");
        const selected = yield* selectOffer(tx, app, ordinaryCatalog, free.id, noMappings);
        assert.strictEqual(
          Option.getOrThrow(selected).planVersion.id,
          Result.getOrThrow(first).planVersionId,
        );
        assert.isEmpty(yield* selectFreeDefaults(tx, app, ordinaryCatalog));
        for (const plans of [[], [incompatible]]) {
          const offer = yield* selectOffer(
            tx,
            app,
            prepareCatalog(plans, "usd"),
            free.id,
            noMappings,
          );
          assert.isTrue(Option.isNone(offer));
        }
      }),
    );
    const versions = yield* db.all(app.synza_plan_version);
    const activity = yield* db.all(app.synza_activity_log);
    assert.lengthOf(versions, 2);
    assert.isEmpty(activity);
  }),
);

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
// @lat: [[catalog#Choose default Plans]]
it.effect("selects identical Free offers by Plan ID without making either a default", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const basic = plan({ id: "basic", group: "base", default: false });
    const starter = plan({ id: "starter", group: "base" });
    // Give starter a higher version so an unscoped version query cannot pass by tie order.
    const [previous] = yield* retainCatalog(
      db,
      app,
      prepareCatalog([{ ...starter, includes: free.includes }], "usd"),
    );
    Result.getOrThrow(previous);
    const [first] = yield* retainCatalog(db, app, prepareCatalog([basic], "usd"));
    const [second] = yield* retainCatalog(db, app, prepareCatalog([starter], "usd"));
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        for (const [requested, result] of [
          [basic, first],
          [starter, second],
        ] as const) {
          const catalog = prepareCatalog([requested], "usd");
          const offer = yield* selectOffer(tx, app, catalog, requested.id, noMappings);
          const selected = Option.getOrThrow(offer);
          assert.strictEqual(selected.plan.id, requested.id);
          assert.strictEqual(selected.planVersion.id, Result.getOrThrow(result).planVersionId);
          assert.isEmpty(yield* selectFreeDefaults(tx, app, catalog));
        }
        const omitted = yield* selectOffer(
          tx,
          app,
          prepareCatalog([basic], "usd"),
          starter.id,
          noMappings,
        );
        assert.isTrue(Option.isNone(omitted));
      }),
    );
  }),
);

// @lat: [[catalog#Examples]]
it.effect("selects an explicit ready cycle without borrowing another version's cycles", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const changed = { ...pro, includes: [credits({ limit: 20, reset: "month" })] };
    const versions = yield* Effect.forEach([pro, changed, pro], (declaration) =>
      Effect.gen(function* () {
        const [result] = yield* retainCatalog(db, app, prepareCatalog([declaration], "usd"));
        return Result.getOrThrow(result).planVersionId;
      }),
    );
    const [first, second, third] = versions;
    assert.strictEqual(first, third);
    const catalog = prepareCatalog([pro], "usd");
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const partial = new Map([
          [first, [quarter]],
          [second, [month, quarter, year]],
        ]);
        const select = (choice?: BillingChoice) =>
          selectOffer(tx, app, catalog, pro.id, evidence(partial), choice);
        assert.isTrue(Option.isNone(yield* select()));
        assert.isTrue(Option.isNone(yield* select(month)));
        const selected = Option.getOrThrow(yield* select(quarter));
        assert.strictEqual(selected.planVersion.id, first);
        assert.deepStrictEqual(selected.mappings, [{ ...quarter, priceId: first }]);
        partial.set(first, [month, quarter, year]);
        assert.strictEqual(Option.getOrThrow(yield* select(month)).planVersion.id, first);
        const wrongCurrency = yield* selectOffer(
          tx,
          app,
          prepareCatalog([pro], "eur"),
          pro.id,
          noMappings,
          month,
        );
        assert.isTrue(Option.isNone(wrongCurrency));
      }),
    );
  }),
);

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
it.effect("selects one-time terms only with an accepted mapping", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const pack = plan({ id: "pack", prices: [{ amount: 2 }] });
    const catalog = prepareCatalog([pack], "usd");
    const [result] = yield* retainCatalog(db, app, catalog);
    const { planVersionId } = Result.getOrThrow(result);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const missing = new Map([[planVersionId, []]]);
        const unmapped = yield* selectOffer(tx, app, catalog, pack.id, evidence(missing));
        assert.isTrue(Option.isNone(unmapped));
        const accepted = new Map([[planVersionId, [{ interval: "once" } as const]]]);
        const offer = yield* selectOffer(tx, app, catalog, pack.id, evidence(accepted));
        assert.strictEqual(Option.getOrThrow(offer).planVersion.id, planVersionId);
      }),
    );
  }),
);

// @lat: [[catalog#Choose default Plans]]
it.effect("selects only declared matching Free defaults", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const replacement = plan({ id: "replacement", group: "base", default: true });
    const paid = { ...pro, group: "paid" };
    const other = { ...free, id: "other", group: "extra" };
    const [old, retained, extra] = yield* retainCatalog(
      db,
      app,
      prepareCatalog([free, paid, other], "usd"),
    );
    Result.getOrThrow(old);
    Result.getOrThrow(retained);
    const [current] = yield* retainCatalog(db, app, prepareCatalog([replacement], "usd"));
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const selected = yield* selectFreeDefaults(
          tx,
          app,
          prepareCatalog([replacement, paid, other], "usd"),
        );
        assert.sameMembers(
          selected.map((offer) => offer.planVersion.id),
          [Result.getOrThrow(current).planVersionId, Result.getOrThrow(extra).planVersionId],
        );
        const moved = yield* selectFreeDefaults(
          tx,
          app,
          prepareCatalog([{ ...replacement, group: "new" }], "usd"),
        );
        assert.isEmpty(moved);
      }),
    );
  }),
);

// @lat: [[boundaries#Application composition]]
it.effect("reads the caller's uncommitted terms and propagates Jazz failures", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const trial = plan({ id: "trial", default: true, group: "trial" });
    const catalog = prepareCatalog([trial], "usd");
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const row = yield* tx.insert(app.synza_plan_version, {
          planId: trial.id,
          version: 1n,
          groupId: "trial",
          commercialHash: catalog.entries[0].commercialHash,
          name: null,
          prices: null,
          priceCurrency: null,
        });
        const defaults = yield* selectFreeDefaults(tx, app, catalog);
        assert.deepStrictEqual(
          defaults.map((offer) => offer.planVersion.id),
          [row.id],
        );
        const error = new JazzError({ operation: "all", cause: "storage unavailable" });
        const failed = { ...tx, all: () => Effect.fail(error) };
        const failure = yield* Effect.flip(selectFreeDefaults(failed, app, catalog));
        assert.strictEqual(failure, error);
      }),
    );
  }),
);
