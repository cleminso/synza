import { assert, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { JazzError } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { findPriceMapping } from "#catalog/mappings.ts";
import { selectFreeDefaults, selectFreeOffer, selectPurchaseOffer } from "#catalog/offers.ts";
import type { BillingChoice } from "#catalog/prices.ts";
import { acceptVersion, findMatchingVersion, prepareCatalog } from "#catalog/versions.ts";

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
    const initial = prepareCatalog([free], "usd");
    const revised = prepareCatalog([moved], "usd");
    const first = yield* acceptVersion(db, app, initial.entries[0], initial.currency);
    const second = yield* acceptVersion(db, app, revised.entries[0], revised.currency);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        for (const [declaration, result] of [
          [free, first],
          [moved, second],
        ] as const) {
          const offer = yield* selectFreeOffer(
            tx,
            app,
            prepareCatalog([declaration], "usd").entries[0],
          );
          assert.strictEqual(Option.getOrThrow(offer).planVersion.id, result.planVersionId);
        }
        const ordinary = { ...free, default: false };
        const ordinaryCatalog = prepareCatalog([ordinary], "usd");
        const selected = yield* selectFreeOffer(tx, app, ordinaryCatalog.entries[0]);
        assert.strictEqual(Option.getOrThrow(selected).planVersion.id, first.planVersionId);
        const defaults = yield* selectFreeDefaults(tx, app, ordinaryCatalog);
        assert.isEmpty(defaults);
        for (const plans of [[], [incompatible]]) {
          const offer = yield* selectFreeOffer(tx, app, prepareCatalog(plans, "usd").entries[0]);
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
    const previous = prepareCatalog([{ ...starter, includes: free.includes }], "usd");
    yield* acceptVersion(db, app, previous.entries[0], previous.currency);
    const basicCatalog = prepareCatalog([basic], "usd");
    const starterCatalog = prepareCatalog([starter], "usd");
    const first = yield* acceptVersion(db, app, basicCatalog.entries[0], basicCatalog.currency);
    const second = yield* acceptVersion(
      db,
      app,
      starterCatalog.entries[0],
      starterCatalog.currency,
    );
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        for (const [requested, result] of [
          [basic, first],
          [starter, second],
        ] as const) {
          const catalog = prepareCatalog([requested], "usd");
          const selected = yield* selectFreeOffer(tx, app, catalog.entries[0]);
          assert.strictEqual(Option.getOrThrow(selected).planVersion.planId, requested.id);
          assert.strictEqual(Option.getOrThrow(selected).planVersion.id, result.planVersionId);
          const defaults = yield* selectFreeDefaults(tx, app, catalog);
          assert.isEmpty(defaults);
        }
        const omitted = prepareCatalog([basic], "usd").entries.find(
          ({ plan }) => plan.id === starter.id,
        );
        const absent = yield* selectFreeOffer(tx, app, omitted);
        assert.isTrue(Option.isNone(absent));
      }),
    );
  }),
);

// @lat: [[catalog#Examples]]
it.effect("selects an explicit ready cycle without borrowing another version's cycles", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const changed = { ...pro, includes: [credits({ limit: 20, reset: "month" })] };
    const catalog = prepareCatalog([pro], "usd");
    const revised = prepareCatalog([changed], "usd");
    const [{ planVersionId: first }, { planVersionId: second }, { planVersionId: third }] =
      yield* Effect.forEach([catalog, revised, catalog], (current) =>
        acceptVersion(db, app, current.entries[0], current.currency),
      );
    assert.strictEqual(first, third);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const partial = new Map([
          [first, [quarter]],
          [second, [month, quarter, year]],
        ]);
        const match = yield* findMatchingVersion(tx, app, catalog.entries[0]);
        const version = Option.getOrThrow(match);
        assert.strictEqual(version.id, first);
        const select = (choice: BillingChoice) =>
          findPriceMapping(tx, version.id, pro.prices!, choice, evidence(partial));
        const absent = yield* select(month);
        assert.isTrue(Option.isNone(absent));
        const quarterly = yield* select(quarter);
        assert.deepStrictEqual(Option.getOrThrow(quarterly), { ...quarter, priceId: first });
        partial.set(first, [month, quarter, year]);
        const monthly = yield* select(month);
        assert.strictEqual(Option.getOrThrow(monthly).priceId, first);
        const wrongCurrency = yield* findMatchingVersion(
          tx,
          app,
          prepareCatalog([pro], "eur").entries[0],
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
    const catalog = prepareCatalog([pack], "eur");
    const { planVersionId } = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const missing = new Map([[planVersionId, []]]);
        const unmapped = yield* selectPurchaseOffer(
          tx,
          { tables: app, catalog, provider: { catalog: { mappings: evidence(missing) } } },
          pack.id,
        );
        assert.isTrue(Option.isNone(unmapped));
        const accepted = new Map([[planVersionId, [{ interval: "once" } as const]]]);
        const offer = yield* selectPurchaseOffer(
          tx,
          { tables: app, catalog, provider: { catalog: { mappings: evidence(accepted) } } },
          pack.id,
        );
        assert.deepStrictEqual(Option.getOrThrow(offer), {
          allowQuantity: false,
          planVersionId,
          priceId: planVersionId,
          amountCents: 200n,
          currency: "eur",
          inclusions: [],
        });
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
    const initial = prepareCatalog([free, paid, other], "usd");
    const [old, , extra] = yield* Effect.forEach(initial.entries, (entry) =>
      acceptVersion(db, app, entry, initial.currency),
    );
    const revised = prepareCatalog([replacement], "usd");
    const current = yield* acceptVersion(db, app, revised.entries[0], revised.currency);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const selected = yield* selectFreeDefaults(
          tx,
          app,
          prepareCatalog([replacement, paid, other], "usd"),
        );
        assert.sameMembers(
          selected.map((offer) => offer.planVersion.id),
          [current.planVersionId, extra.planVersionId],
        );
        const explicit = yield* selectFreeOffer(tx, app, prepareCatalog([free], "usd").entries[0]);
        assert(Option.isSome(explicit));
        const withExplicit = yield* selectFreeDefaults(
          tx,
          app,
          prepareCatalog([replacement, other], "usd"),
          explicit.value,
        );
        assert.sameMembers(
          withExplicit.map((offer) => offer.planVersion.id),
          [old.planVersionId, extra.planVersionId],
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
