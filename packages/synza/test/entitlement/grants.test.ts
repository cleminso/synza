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
import { acceptStart } from "#subscription/activation.ts";

import { customerReadContext, saveCustomer } from "../customer/save.ts";
import { authorityClients } from "../jazz/authority.ts";
import { beforeFirstCommit } from "../jazz/beforeFirstCommit.ts";
import { app, database } from "../jazz/memory.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const access = feature({ id: "access", kind: "boolean" });
const paid = plan({
  id: "paid",
  prices: [{ amount: 10, interval: "month" }],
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
    const { id: customerId } = yield* saveCustomer(db, app, { id: "org" });
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const purchase = yield* tx.insert(app.synza_purchase, {
          customerId,
          planVersionId,
          quantity: 1n,
          interaction: "interactive",
          route: "direct",
        });
        const terms = yield* purchaseTerms(tx, app, purchase);
        yield* acceptPayment(tx, app, {
          terms,
          state: { status: "settled" },
          record: () => Effect.void,
        });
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
      assert.include(error, { _tag: "InvalidEntitlementSource", field: "featureId" });
      assert.ok("entitlementId" in error);
      assert.include([id, copy.id], error.entitlementId);
    }
    assert.deepStrictEqual(yield* rows, before);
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
      const { id: customerId } = yield* saveCustomer(db, app, { id: "org" });
      const terms = yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          const purchase = yield* tx.insert(app.synza_purchase, {
            customerId,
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
              terms: { ...terms, quantity, amount: (terms.amount / terms.quantity) * quantity },
              state: { status: "settled" },
              record: () => Effect.void,
            },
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
    const catalog = prepareCatalog([paid], "usd");
    const { planVersionId } = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    const { id: customerId } = yield* saveCustomer(db, app, { id: "org" });
    const selection = yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const [term] = yield* tx.all(app.synza_plan_feature.where({ planVersionId }));
        yield* tx.insert(app.synza_plan_feature, {
          planVersionId,
          featureId: term.featureId,
          limit: term.limit,
          resetInterval: term.resetInterval,
        });
        return yield* tx.insert(app.synza_subscription, {
          customerId,
          planVersionId,
          phase: "pending",
          billingInterval: "month",
          billingIntervalCount: 1,
        });
      }),
    );
    const error = yield* Effect.flip(
      billingTransaction(db, (tx) =>
        acceptStart(
          tx,
          app,
          { ...selection, sourceAssignment: null },
          { status: "settled", eligible: true, cutoff: null },
        ),
      ),
    );
    assert.include(error, { _tag: "InvalidGrant", planVersionId });
    assert.deepStrictEqual(yield* db.all(app.synza_subscription), [selection]);
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.isEmpty(yield* db.all(app.synza_activity_log.where({ kind: "subscription.activated" })));
  }),
);

// @lat: [[entitlement#Grant allocations]]
for (const offer of [paid, pack]) {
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
      const { id: customerId } = yield* saveCustomer(left, app, { id: "org" });
      const recurring = offer === paid;
      const { id } = yield* billingTransaction(left, (tx) =>
        Effect.gen(function* () {
          if (recurring)
            return yield* tx.insert(app.synza_subscription, {
              customerId,
              planVersionId,
              phase: "pending",
              billingInterval: "month",
              billingIntervalCount: 1,
            });
          return yield* tx.insert(app.synza_purchase, {
            customerId,
            planVersionId,
            quantity: 2n,
            interaction: "interactive",
            route: "direct",
          });
        }),
      );
      const accept = (db: JazzDb) =>
        billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            if (recurring) {
              const selection = Option.getOrThrow(
                yield* tx.one(
                  app.synza_subscription.where({ id }).include({ sourceAssignment: true }),
                ),
              );
              const decision = yield* acceptStart(tx, app, selection, {
                status: "settled",
                cutoff: null,
                eligible: true,
              });
              assert.strictEqual(
                decision,
                selection.phase === "pending" ? "activated" : "accepted",
              );
            } else {
              const purchase = Option.getOrThrow(yield* tx.one(app.synza_purchase.where({ id })));
              const terms = yield* purchaseTerms(tx, app, purchase);
              assert.isTrue(
                yield* acceptPayment(tx, app, {
                  terms,
                  state: { status: "settled" },
                  record: () => Effect.void,
                }),
              );
            }
          }),
        );
      const acceptedIds = new Map<string, string>();
      const winner = Effect.gen(function* () {
        yield* accept(right);
        for (const row of yield* right.all(app.synza_entitlement))
          acceptedIds.set(row.featureId, row.id);
        assert.deepStrictEqual(
          yield* report(
            { db: right, tables: app, plans: [] },
            { customerId: "org", featureId: "credits", amount: 3 },
          ),
          { success: true, consumed: 3n },
        );
      });
      yield* accept(beforeFirstCommit(left, winner));
      const grants = yield* left.all(app.synza_entitlement.include({ feature: true }));
      assert.lengthOf(grants, 2);
      assert.deepStrictEqual(new Map(grants.map((row) => [row.featureId, row.id])), acceptedIds);
      for (const row of grants)
        assert.include(row, {
          customerId,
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
