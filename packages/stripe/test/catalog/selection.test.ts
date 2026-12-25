import { assert, it } from "@effect/vitest";
import { Effect, Option, Predicate } from "effect";

import { plan } from "synza/catalog";
import type { BillingReads } from "synza/provider";

import { readPriceMappings } from "#catalog/mappings.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { resolveOffer, resolvePurchaseOffer } from "../../../synza/src/catalog/offers.ts";
import { acceptVersion, prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { memoryDatabase } from "../../../synza/test/jazz/memory.ts";

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
it.effect("reads only the selected version's accepted mappings in the caller's transaction", () =>
  Effect.gen(function* () {
    const db = yield* memoryDatabase({ app, permissions });
    const pack = plan({ id: "pack", prices: [{ amount: 1 }] });
    const free = plan({ id: "free" });
    const monthly = plan({ id: "monthly", prices: [{ amount: 1, interval: "month" }] });
    const catalog = prepareCatalog([pack, free, monthly], "usd");
    const initial = prepareCatalog([{ ...pack, group: "old" }], "usd");
    const previous = yield* acceptVersion(db, app, initial.entries[0], initial.currency);
    const { planVersionId } = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    yield* acceptVersion(db, app, catalog.entries[1], catalog.currency);
    const recurring = yield* acceptVersion(db, app, catalog.entries[2], catalog.currency);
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
          one: Effect.fnUntraced(function* (query) {
            const row = yield* tx.one(query);
            yield* observe(query._table, Option.toArray(row));
            return row;
          }),
          all: Effect.fnUntraced(function* (query) {
            const rows = yield* tx.all(query);
            yield* observe(query._table, rows);
            return rows;
          }),
        };
        const mappings = (attempt: BillingReads, id: string) => readPriceMappings(attempt, app, id);
        const ctx = {
          tables: app,
          catalog,
          provider: { catalog: { mappings } },
        };
        const select = resolvePurchaseOffer(reads, ctx, pack.id);
        const mapping = {
          planVersionId,
          stripePriceId: "price",
          stripeProductId: "product",
          billingInterval: "once",
        } as const;
        yield* tx.insert(app.synza_stripe_plan, {
          ...mapping,
          planVersionId: previous.planVersionId,
          stripePriceId: "previous",
        });
        assert.deepInclude(yield* Effect.flip(select), { _tag: "OfferUnavailable" });
        assert.strictEqual(logicalReads, 2);
        assert.deepStrictEqual(loaded, [planVersionId]);
        yield* tx.insert(app.synza_stripe_plan, mapping);
        logicalReads = 0;
        const selected = yield* select;
        assert.strictEqual(logicalReads, 3);
        assert.strictEqual(selected.planVersionId, planVersionId);
        assert.deepStrictEqual(loaded, [planVersionId, planVersionId]);
        assert.strictEqual(selected.providerPriceId, "price");

        // @lat: [[subscription#New subscriptions#Billing cycle selection]]
        logicalReads = 0;
        const subscription = yield* Effect.flip(
          resolveOffer(reads, app, { planId: pack.id }, catalog.entries[0], mappings),
        );
        assert.deepInclude(subscription, { _tag: "InvalidOfferSelection" });
        assert.strictEqual(logicalReads, 2);

        // @lat: [[catalog#Publish and update Plans#Purchase selection]]
        logicalReads = 0;
        const mismatch = yield* Effect.flip(
          resolveOffer(reads, app, { planId: monthly.id }, catalog.entries[1], mappings),
        );
        assert.deepInclude(mismatch, { _tag: "OfferUnavailable", planId: monthly.id });
        assert.strictEqual(logicalReads, 0);

        // @lat: [[purchase#Buy a Plan]]
        logicalReads = 0;
        const purchase = yield* Effect.flip(resolvePurchaseOffer(reads, ctx, free.id));
        assert.deepInclude(purchase, { _tag: "InvalidOfferSelection" });
        assert.strictEqual(logicalReads, 1);

        const buyMonthly = resolvePurchaseOffer(reads, ctx, monthly.id);
        logicalReads = 0;
        assert.deepInclude(yield* Effect.flip(buyMonthly), { _tag: "OfferUnavailable" });
        assert.strictEqual(logicalReads, 2);

        yield* tx.insert(app.synza_stripe_plan, {
          ...mapping,
          planVersionId: recurring.planVersionId,
          stripePriceId: "recurring",
          billingInterval: "month",
          billingIntervalCount: 1,
        });
        logicalReads = 0;
        assert.deepInclude(yield* Effect.flip(buyMonthly), { _tag: "InvalidOfferSelection" });
        assert.strictEqual(logicalReads, 2);

        const extra = yield* tx.insert(app.synza_stripe_plan, {
          ...mapping,
          stripePriceId: "monthly",
          billingInterval: "month",
          billingIntervalCount: 1,
        });
        const unexpected = yield* Effect.flip(select);
        assert.deepInclude(unexpected, { _tag: "MappingConflict", planVersionId });
        assert(unexpected instanceof Error);
        assert.match(unexpected.message, /month.*1/);
        yield* tx.delete(app.synza_stripe_plan, extra.id);
        yield* tx.insert(app.synza_stripe_plan, { ...mapping, stripePriceId: "other" });
        const conflict = yield* Effect.flip(select);
        assert.deepInclude(conflict, {
          _tag: "PriceReferenceConflict",
          planVersionId,
          field: "duplicate billing cycle",
        });
        assert(conflict instanceof Error);
        assert.include(conflict.message, "duplicate billing cycle");
        assert.include(conflict.message, planVersionId);
      }),
    );
  }),
);
