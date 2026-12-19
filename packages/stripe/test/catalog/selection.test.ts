import { assert, it } from "@effect/vitest";
import { Effect, Option, Predicate, Result } from "effect";

import { plan } from "synza/catalog";
import type { BillingReads } from "synza/provider";

import { readMappings } from "#catalog/provider.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { retainCatalog } from "../../../synza/src/catalog/retention.ts";
import { selectOffer } from "../../../synza/src/catalog/selection.ts";
import { prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
it.effect("reads only the selected version's accepted mappings in the caller's transaction", () =>
  Effect.gen(function* () {
    const db = yield* memoryDatabase({ app, permissions });
    const pack = plan({ id: "pack", prices: [{ amount: 1 }] });
    const catalog = prepareCatalog([pack], "usd");
    const [previous] = yield* retainCatalog(
      db,
      app,
      prepareCatalog([{ ...pack, group: "old" }], "usd"),
    );
    const [result] = yield* retainCatalog(db, app, catalog);
    const { planVersionId } = Result.getOrThrow(result);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const loaded: string[] = [];
        let logicalReads = 0;
        const observe = (table: string, rows: readonly unknown[]) =>
          Effect.sync(() => {
            logicalReads++;
            if (table !== app.synza_plan_version._table) return;
            for (const row of rows) {
              if (Predicate.hasProperty(row, "id")) loaded.push(String(row.id));
            }
          });
        const reads: BillingReads = {
          ...tx,
          one: (query) =>
            tx.one(query).pipe(Effect.tap((row) => observe(query._table, Option.toArray(row)))),
          all: (query) => tx.all(query).pipe(Effect.tap((rows) => observe(query._table, rows))),
        };
        const select = selectOffer(reads, app, catalog, pack.id, (attempt, id) =>
          readMappings(attempt, app, id),
        );
        const mapping = {
          planVersionId,
          stripePriceId: "price",
          stripeProductId: "product",
          billingInterval: "once",
        } as const;
        yield* tx.insert(app.synza_stripe_plan, {
          ...mapping,
          planVersionId: Result.getOrThrow(previous).planVersionId,
          stripePriceId: "previous",
        });
        const unmapped = yield* select;
        assert.isTrue(Option.isNone(unmapped));
        assert.strictEqual(logicalReads, 2);
        assert.deepStrictEqual(loaded, [planVersionId]);
        yield* tx.insert(app.synza_stripe_plan, mapping);
        logicalReads = 0;
        const selected = yield* select;
        assert.strictEqual(logicalReads, 3);
        assert.strictEqual(Option.getOrThrow(selected).planVersion.id, planVersionId);
        assert.deepStrictEqual(loaded, [planVersionId, planVersionId]);
        assert.deepStrictEqual(Option.getOrThrow(selected).mappings, [
          { interval: "once", priceId: "price" },
        ]);
        const extra = yield* tx.insert(app.synza_stripe_plan, {
          ...mapping,
          stripePriceId: "monthly",
          billingInterval: "month",
          billingIntervalCount: 1,
        });
        const unexpected = yield* Effect.flip(select);
        assert.deepInclude(unexpected, { _tag: "MappingConflict", planVersionId });
        assert.match(unexpected.message, /month.*1/);
        yield* tx.delete(app.synza_stripe_plan, extra.id);
        yield* tx.insert(app.synza_stripe_plan, { ...mapping, stripePriceId: "other" });
        const conflict = yield* Effect.flip(select);
        assert.deepInclude(conflict, { _tag: "MappingConflict", planVersionId });
      }),
    );
  }),
);
