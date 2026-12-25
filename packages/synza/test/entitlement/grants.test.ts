import { assert, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";
import { getCustomer, listCustomers } from "#customer/read.ts";
import { check, report } from "#entitlement/usage.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { acceptPayment } from "#purchase/acceptance.ts";
import { purchaseTerms } from "#purchase/terms.ts";

import { customerReadContext, saveCustomer } from "../customer/save.ts";
import { authorityClients } from "../jazz/authority.ts";
import { beforeFirstCommit } from "../jazz/beforeFirstCommit.ts";
import { app, database } from "../jazz/memory.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const access = feature({ id: "access", kind: "boolean" });
const free = plan({
  id: "free",
  group: "base",
  default: true,
  includes: [credits({ limit: 10, reset: "week" }), access()],
});
const pack = plan({
  id: "pack",
  prices: [{ amount: 10 }],
  includes: [credits({ limit: 5 }), access()],
  allowQuantity: true,
});

// @lat: [[entitlement#Grant allocations]]
it.effect("a duplicate purchased allocation cannot increase access or fund a deduction", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const catalog = prepareCatalog([pack], "usd");
    const { planVersionId } = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    const { id: synzaCustomerId } = yield* saveCustomer(db, app, { id: "org" });
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const purchase = yield* tx.insert(app.synza_purchase, {
          synzaCustomerId,
          planVersionId,
          quantity: 1n,
          interaction: "interactive",
          route: "direct",
        });
        const terms = yield* purchaseTerms(tx, app, purchase);
        yield* acceptPayment(
          tx,
          app,
          {
            terms,
            state: { status: "settled" },
            record: () => Effect.void,
          },
          "org",
        );
      }),
    );
    const ctx = { db, tables: app, plans: [] };
    const target = { customerId: "org", featureId: "credits" };
    const access = check(ctx, { ...target, required: 8 });
    assert.deepStrictEqual(yield* access, { allowed: false, balance: { remaining: 5n } });
    const { id, ...duplicate } = Option.getOrThrow(
      yield* db.one(app.synza_entitlement.where({ limit: 5n })),
    );
    const copy = yield* billingTransaction(db, (tx) => tx.insert(app.synza_entitlement, duplicate));
    const rows = db.all(app.synza_entitlement.orderBy("id"));
    const before = yield* rows;
    const customers = customerReadContext(db, app);
    for (const error of [
      yield* Effect.flip(access),
      yield* Effect.flip(report(ctx, { ...target, amount: 8 })),
      yield* Effect.flip(getCustomer(customers, { id: "org" })),
      yield* Effect.flip(listCustomers(customers)),
    ]) {
      assert.include(error, { _tag: "InvalidEntitlementSource", field: "synzaFeatureId" });
      assert.ok("entitlementId" in error);
      assert.include([id, copy.id], error.entitlementId);
    }
    assert.deepStrictEqual(yield* rows, before);
  }),
);

// @lat: [[allowance#Atomic acceptance]]
it.effect("a competing deduction changes recurring-only funding to mixed funding on retry", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const catalog = prepareCatalog([free, pack], "usd");
    const [, version] = yield* Effect.forEach(catalog.entries, (entry) =>
      acceptVersion(left, app, entry, catalog.currency),
    );
    const { id: synzaCustomerId } = yield* saveCustomer(left, app, { id: "org" }, catalog);
    yield* billingTransaction(left, (tx) =>
      Effect.gen(function* () {
        const purchase = yield* tx.insert(app.synza_purchase, {
          synzaCustomerId,
          planVersionId: version.planVersionId,
          quantity: 1n,
          interaction: "interactive",
          route: "direct",
        });
        yield* acceptPayment(
          tx,
          app,
          {
            terms: yield* purchaseTerms(tx, app, purchase),
            state: { status: "settled" },
            record: () => Effect.void,
          },
          "org",
        );
      }),
    );
    const target = { customerId: "org", featureId: "credits" };
    const ctx = { db: right, tables: app, plans: [] };
    const rows = right.all(app.synza_entitlement.orderBy("id"));
    const before = yield* rows;
    assert.sameMembers(
      before.map((row) => row.limit),
      [10n, 5n, null, null],
    );
    const expected = before.map((row) => ({
      ...row,
      balance: row.limit === null ? null : row.subscriptionId ? 0n : 1n,
    }));
    const compete = Effect.gen(function* () {
      assert.deepStrictEqual(yield* report(ctx, { ...target, amount: 8 }), {
        success: true,
        consumed: 8n,
      });
    });
    const result = yield* report(
      { ...ctx, db: beforeFirstCommit(left, compete) },
      { ...target, amount: 6 },
    );
    assert.deepStrictEqual(result, { success: true, consumed: 6n });
    assert.deepStrictEqual(yield* rows, expected);
    assert.deepStrictEqual(yield* report(ctx, { ...target, amount: 2 }), {
      success: false,
      consumed: 0n,
    });
    assert.deepStrictEqual(yield* check(ctx, target), {
      allowed: true,
      balance: { remaining: 1n },
    });
    assert.deepStrictEqual(yield* rows, expected);
  }),
);

// @lat: [[purchase#Grant access or units]]
it.effect(
  "rejects conflicting settlement quantity and duplicate inclusions without partial acceptance",
  () =>
    Effect.gen(function* () {
      const db = yield* database;
      const catalog = prepareCatalog([pack], "usd");
      const { planVersionId } = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
      const { id: synzaCustomerId } = yield* saveCustomer(db, app, { id: "org" });
      const terms = yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          const purchase = yield* tx.insert(app.synza_purchase, {
            synzaCustomerId,
            planVersionId,
            quantity: 2n,
            interaction: "interactive",
            route: "direct",
          });
          return yield* purchaseTerms(tx, app, purchase);
        }),
      );
      const inclusions = yield* db.all(app.synza_plan_feature.where({ planVersionId }));
      const settle = (quantity: bigint, selected: typeof inclusions) =>
        billingTransaction(db, (tx) =>
          acceptPayment(
            tx,
            app,
            {
              terms: { ...terms, quantity, totalAmountCents: terms.unitAmountCents * quantity },
              state: { status: "settled" },
              record: () => Effect.void,
            },
            "org",
            selected,
          ),
        );
      assert.strictEqual((yield* Effect.flip(settle(3n, inclusions)))._tag, "InvalidPurchase");
      assert.strictEqual(
        (yield* Effect.flip(settle(2n, [...inclusions, inclusions[0]])))._tag,
        "InvalidGrant",
      );
      assert.isNull(Option.getOrThrow(yield* db.one(app.synza_purchase)).acceptedAt);
      assert.isEmpty(yield* db.all(app.synza_entitlement));
      assert.isEmpty(yield* db.all(app.synza_activity_log.where({ kind: "purchase.accepted" })));
    }),
);

// @lat: [[entitlement#Grant allocations]]
it.effect("a duplicate inclusion rolls back activation and all grants", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const catalog = prepareCatalog([free], "usd");
    const { planVersionId } = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    const duplicate = yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const [term] = yield* tx.all(app.synza_plan_feature.where({ planVersionId }));
        return yield* tx.insert(app.synza_plan_feature, {
          planVersionId,
          synzaFeatureId: term.synzaFeatureId,
          limit: term.limit,
          resetInterval: term.resetInterval,
        });
      }),
    );
    const error = yield* Effect.flip(saveCustomer(db, app, { id: "org" }, catalog));
    assert.include(error, {
      _tag: "InvalidGrant",
      planVersionId,
      synzaFeatureId: duplicate.synzaFeatureId,
    });
    assert.isEmpty(yield* db.all(app.synza_customer));
    assert.isEmpty(yield* db.all(app.synza_subscription));
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.isEmpty(yield* db.all(app.synza_activity_log.where({ kind: "subscription.activated" })));
  }),
);

// @lat: [[entitlement#Grant allocations]]
for (const offer of [free, pack]) {
  it.effect(`competing ${offer.id} acceptances grant each Feature once and preserve usage`, () =>
    Effect.gen(function* () {
      const { left, right } = yield* authorityClients({ app, permissions });
      const catalog = prepareCatalog([offer], "usd");
      const { planVersionId } = yield* acceptVersion(
        left,
        app,
        catalog.entries[0],
        catalog.currency,
      );
      const recurring = offer === free;
      const reservePurchase = Effect.gen(function* () {
        const { id: synzaCustomerId } = yield* saveCustomer(left, app, { id: "org" });
        return yield* billingTransaction(left, (tx) =>
          tx.insert(app.synza_purchase, {
            synzaCustomerId,
            planVersionId,
            quantity: 2n,
            interaction: "interactive",
            route: "direct",
          }),
        );
      });
      const reserved = recurring ? undefined : yield* reservePurchase;
      const accept = (db: JazzDb) => {
        if (!reserved) return saveCustomer(db, app, { id: "org" }, catalog).pipe(Effect.asVoid);
        const { id } = reserved;
        return billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            const purchase = Option.getOrThrow(yield* tx.one(app.synza_purchase.where({ id })));
            const terms = yield* purchaseTerms(tx, app, purchase);
            const result = yield* acceptPayment(
              tx,
              app,
              {
                terms,
                state: { status: "settled" },
                record: () => Effect.void,
              },
              "org",
            );
            assert.isTrue(result.accepted);
          }),
        );
      };
      const acceptedIds = new Map<string, string>();
      const winner = Effect.gen(function* () {
        yield* accept(right);
        for (const row of yield* right.all(app.synza_entitlement))
          acceptedIds.set(row.synzaFeatureId, row.id);
        assert.deepStrictEqual(
          yield* report(
            { db: right, tables: app, plans: [] },
            { customerId: "org", featureId: "credits", amount: 3 },
          ),
          { success: true, consumed: 3n },
        );
      });
      yield* accept(beforeFirstCommit(left, winner));
      const { id, synzaCustomerId } =
        reserved ?? Option.getOrThrow(yield* left.one(app.synza_subscription));
      assert.lengthOf(yield* left.all(app.synza_customer), 1);
      assert.lengthOf(yield* left.all(app.synza_subscription), recurring ? 1 : 0);
      const grants = yield* left.all(app.synza_entitlement.include({ feature: true }));
      assert.lengthOf(grants, 2);
      assert.deepStrictEqual(
        new Map(grants.map((row) => [row.synzaFeatureId, row.id])),
        acceptedIds,
      );
      for (const row of grants)
        assert.include(row, {
          synzaCustomerId,
          subscriptionId: recurring ? id : null,
          purchaseId: recurring ? null : id,
        });
      assert.deepInclude(
        grants.find((row) => row.feature?.featureId === "credits"),
        {
          limit: 10n,
          balance: 7n,
          resetInterval: recurring ? "week" : null,
          nextResetAt: recurring ? new Date(604800000) : null,
        },
      );
      assert.include(
        grants.find((row) => row.feature?.featureId === "access"),
        { limit: null, balance: null, resetInterval: null, nextResetAt: null },
      );
      assert.lengthOf(
        yield* left.all(
          app.synza_activity_log.where({
            kind: recurring ? "subscription.activated" : "purchase.accepted",
          }),
        ),
        1,
      );
    }),
  );
}
