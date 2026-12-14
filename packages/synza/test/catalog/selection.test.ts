import { assert, it } from "@effect/vitest";
import { Effect, Option, Result } from "effect";
import { JazzError } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { retainCatalog } from "#catalog/retention.ts";
import { selectFreeDefaults, selectOffer } from "#catalog/selection.ts";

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
    const [first] = yield* retainCatalog(db, app, [free], "usd");
    const [second] = yield* retainCatalog(db, app, [moved], "usd");
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        for (const [declaration, result] of [
          [free, first],
          [moved, second],
        ] as const) {
          const offer = yield* selectOffer(tx, app, [declaration], "usd", free.id);
          assert.strictEqual(
            Option.getOrThrow(offer).planVersionId,
            Result.getOrThrow(result).planVersionId,
          );
        }
        for (const plans of [[], [incompatible], [{ ...free, default: false }]]) {
          const offer = yield* selectOffer(tx, app, plans, "usd", free.id);
          assert.isTrue(Option.isNone(offer));
        }
      }),
    );
    const versions = yield* db.all(app.synza_plan_version);
    const activity = yield* db.all(app.synza_activity_log);
    assert.lengthOf(versions, 2);
    assert.lengthOf(activity, 2);
  }),
);

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
// @lat: [[catalog#Choose default Plans]]
it.effect("selects identical Free offers by Plan ID without making either a default", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const basic = plan({ id: "basic", group: "base", default: false });
    const starter = plan({ id: "starter", group: "base" });
    const plans = [basic, starter];
    // Give starter a higher version so an unscoped version query cannot pass by tie order.
    const [previous] = yield* retainCatalog(
      db,
      app,
      [{ ...starter, includes: free.includes }],
      "usd",
    );
    Result.getOrThrow(previous);
    const [first, second] = yield* retainCatalog(db, app, plans, "usd");
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        for (const [requested, result] of [
          [basic, first],
          [starter, second],
        ] as const) {
          const offer = yield* selectOffer(tx, app, plans, "usd", requested.id);
          const selected = Option.getOrThrow(offer);
          assert.strictEqual(selected.plan.id, requested.id);
          assert.strictEqual(selected.planVersionId, Result.getOrThrow(result).planVersionId);
        }
        const omitted = yield* selectOffer(tx, app, [basic], "usd", starter.id);
        assert.isTrue(Option.isNone(omitted));
        const defaults = yield* selectFreeDefaults(tx, app, plans, "usd");
        assert.isEmpty(defaults);
      }),
    );
  }),
);

// @lat: [[catalog#Examples]]
it.effect(
  "uses the highest matching ready version without borrowing another version's cycles",
  () =>
    Effect.gen(function* () {
      const db = yield* database;
      const changed = { ...pro, includes: [credits({ limit: 20, reset: "month" })] };
      const versions = yield* Effect.forEach([pro, changed, pro], (declaration) =>
        Effect.gen(function* () {
          const [result] = yield* retainCatalog(db, app, [declaration], "usd");
          return Result.getOrThrow(result).planVersionId;
        }),
      );
      const [first, second, third] = versions;
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          const partial = new Map([
            [first, [month, quarter, year]],
            [second, [month, quarter, year]],
            [third, [year, quarter]],
          ]);
          const older = yield* selectOffer(tx, app, [pro], "usd", pro.id, partial);
          assert.strictEqual(Option.getOrThrow(older).planVersionId, first);
          const complete = new Map(partial).set(third, [month, quarter, year]);
          const latest = yield* selectOffer(tx, app, [pro], "usd", pro.id, complete);
          assert.deepStrictEqual(Option.getOrThrow(latest), {
            planVersionId: third,
            version: 3n,
            plan: pro,
            priceCurrency: "usd",
          });
          const wrongCurrency = yield* selectOffer(tx, app, [pro], "eur", pro.id);
          assert.isTrue(Option.isNone(wrongCurrency));
          const unavailable = yield* Effect.flip(
            selectOffer(tx, app, [pro], "usd", pro.id, new Map([[first, [month, quarter, year]]])),
          );
          assert.deepInclude(unavailable, { _tag: "ReadinessUnavailable", planVersionId: third });
        }),
      );
    }),
);

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
it.effect("distinguishes unavailable evidence, missing mappings and accepted one-time terms", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const pack = plan({ id: "pack", prices: [{ amount: 2 }] });
    const [result] = yield* retainCatalog(db, app, [pack], "usd");
    const { planVersionId } = Result.getOrThrow(result);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(selectOffer(tx, app, [pack], "usd", pack.id));
        assert.deepInclude(failure, { _tag: "ReadinessUnavailable", planVersionId });
        const missing = new Map([[planVersionId, []]]);
        const unmapped = yield* selectOffer(tx, app, [pack], "usd", pack.id, missing);
        assert.isTrue(Option.isNone(unmapped));
        const accepted = new Map([[planVersionId, [{ interval: "once" } as const]]]);
        const offer = yield* selectOffer(tx, app, [pack], "usd", pack.id, accepted);
        assert.strictEqual(Option.getOrThrow(offer).planVersionId, planVersionId);
      }),
    );
  }),
);

// @lat: [[catalog#Choose default Plans]]
it.effect("selects only declared matching Free defaults and refuses ambiguous Groups", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const replacement = plan({ id: "replacement", group: "base", default: true });
    const paid = { ...pro, default: true, group: "paid" };
    const other = { ...free, id: "other", group: "extra" };
    const [old, retained, extra] = yield* retainCatalog(db, app, [free, paid, other], "usd");
    Result.getOrThrow(old);
    Result.getOrThrow(retained);
    const [current] = yield* retainCatalog(db, app, [replacement], "usd");
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const selected = yield* selectFreeDefaults(tx, app, [replacement, paid, other], "usd");
        assert.sameMembers(
          selected.map((offer) => offer.planVersionId),
          [Result.getOrThrow(current).planVersionId, Result.getOrThrow(extra).planVersionId],
        );
        const moved = yield* selectFreeDefaults(tx, app, [{ ...replacement, group: "new" }], "usd");
        assert.isEmpty(moved);
        const failure = yield* Effect.flip(
          selectFreeDefaults(tx, app, [free, { ...paid, group: free.group }], "usd"),
        );
        assert.strictEqual(failure._tag, "InvalidCatalog");
      }),
    );
  }),
);

// @lat: [[boundaries#Application composition]]
it.effect("reads the caller's uncommitted terms and propagates Jazz failures", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const trial = plan({ id: "trial", default: true, group: "trial" });
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const row = yield* tx.insert(app.synza_plan_version, {
          planId: trial.id,
          version: 1n,
          groupId: "trial",
          isDefault: true,
          name: null,
          prices: null,
          priceCurrency: null,
        });
        const defaults = yield* selectFreeDefaults(tx, app, [trial], "usd");
        assert.deepStrictEqual(
          defaults.map((offer) => offer.planVersionId),
          [row.id],
        );
        const error = new JazzError({ operation: "all", cause: "storage unavailable" });
        const failed = { ...tx, all: () => Effect.fail(error) };
        const failure = yield* Effect.flip(selectFreeDefaults(failed, app, [trial], "usd"));
        assert.strictEqual(failure, error);
      }),
    );
  }),
);
