import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { feature, plan } from "synza/catalog";

import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";
import { entitlementSummaries } from "#entitlement/allocations.ts";
import { check, report } from "#entitlement/usage.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";

import { app, database } from "../jazz/memory.ts";

const access = feature({ id: "access", kind: "boolean" });
const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const pack = plan({
  id: "pack",
  prices: [{ amount: 1 }],
  includes: [access(), credits({ limit: 10 })],
});
const free = plan({ id: "free", includes: [access()] });
const paid = plan({ id: "paid", prices: [{ amount: 1, interval: "month" }], includes: [access()] });
const now = new Date("2025-04-10T00:00:00Z");

const fixture = Effect.gen(function* () {
  const db = yield* database;
  const catalog = prepareCatalog([pack, free, paid], "usd");
  const [purchase, recurring, monthly] = yield* Effect.forEach(catalog.entries, (entry) =>
    acceptVersion(db, app, entry, catalog.currency),
  );
  const [flag, credit] = yield* db.all(app.synza_feature.orderBy("featureId"));
  const customer = yield* billingTransaction(db, (tx) =>
    tx.insert(app.synza_customer, { customerId: "alice" }),
  );
  const synzaCustomerId = customer.id;
  const read = billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const assignments = yield* tx.all(
        app.synza_subscription
          .where({ synzaCustomerId, endedAt: null })
          .include({ allocations: true }),
      );
      const summaries = yield* entitlementSummaries(tx, app, [synzaCustomerId], assignments, now);
      return summaries.get(synzaCustomerId) ?? [];
    }),
  );
  const grantCredits = (acceptedAt: Date, balance: bigint | null) =>
    billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const { id: purchaseId } = yield* tx.insert(app.synza_purchase, {
          synzaCustomerId,
          planVersionId: purchase.planVersionId,
          acceptedAt,
          quantity: 1n,
          interaction: "interactive",
          route: "direct",
        });
        return yield* tx.insert(app.synza_entitlement, {
          synzaCustomerId,
          purchaseId,
          synzaFeatureId: credit.id,
          balance,
          limit: 10n,
        });
      }),
    );
  return {
    grantCredits,
    db,
    synzaCustomerId,
    read,
    flag,
    credit,
    planVersionId: purchase.planVersionId,
    freeId: recurring.planVersionId,
    paidId: monthly.planVersionId,
  };
});

// @lat: [[allowance#Decision evidence]]
it.effect("distinguishes future and exhausted purchases without auditing unrelated history", () =>
  Effect.gen(function* () {
    const { db, grantCredits, read } = yield* fixture;
    const ctx = { db, tables: app, plans: [] };
    const target = { customerId: "alice", featureId: "credits" };
    const access = check(ctx, target);
    yield* grantCredits(now, 0n);
    assert.deepStrictEqual(yield* access, { allowed: false, balance: null });
    const exhausted = yield* grantCredits(new Date(0), 0n);
    assert.deepStrictEqual(yield* access, { allowed: false, balance: { remaining: 0n } });
    yield* grantCredits(new Date(0), 3n);
    yield* billingTransaction(db, (tx) =>
      tx.update(app.synza_entitlement, exhausted.id, { limit: 0n }),
    );
    assert.deepStrictEqual(yield* access, { allowed: true, balance: { remaining: 3n } });
    assert.deepStrictEqual(yield* report(ctx, target), { success: true, consumed: 1n });
    assert.deepStrictEqual(yield* access, { allowed: true, balance: { remaining: 2n } });
    assert.include(yield* Effect.flip(read), {
      _tag: "InvalidEntitlementAccounting",
      entitlementId: exhausted.id,
    });
  }),
);

// @lat: [[allowance#Decision evidence]]
for (const balance of [null, -1n, 11n, 5n, 0n]) {
  const duplicate = balance === 5n || balance === 0n;
  it.effect(
    `rejects purchased balance ${balance}${duplicate ? " with a duplicate zero claim" : ""}`,
    () =>
      Effect.gen(function* () {
        const { db, grantCredits } = yield* fixture;
        const ctx = { db, tables: app, plans: [] };
        const target = { customerId: "alice", featureId: "credits" };
        const { id, ...terms } = yield* grantCredits(new Date(0), balance);
        if (duplicate)
          yield* billingTransaction(db, (tx) =>
            tx.insert(app.synza_entitlement, { ...terms, balance: 0n }),
          );
        const rows = db.all(app.synza_entitlement.orderBy("id"));
        const before = yield* rows;
        const expected = duplicate
          ? ({ _tag: "InvalidEntitlementSource", field: "synzaFeatureId" } as const)
          : ({
              _tag: "InvalidEntitlementAccounting",
              field: "balance",
              entitlementId: id,
            } as const);
        assert.include(yield* Effect.flip(check(ctx, target)), expected);
        if (balance === 0n)
          assert.deepStrictEqual(yield* report(ctx, target), { success: false, consumed: 0n });
        else assert.include(yield* Effect.flip(report(ctx, target)), expected);
        assert.deepStrictEqual(yield* rows, before);
      }),
  );
}

// @lat: [[allowance#Decision evidence]]
it.effect("distinguishes another Feature from a foreign claim on the same purchased units", () =>
  Effect.gen(function* () {
    const { db, grantCredits, flag } = yield* fixture;
    const ctx = { db, tables: app, plans: [] };
    const target = { customerId: "alice", featureId: "credits" };
    const { synzaCustomerId, purchaseId, synzaFeatureId, limit } = yield* grantCredits(
      new Date(0),
      2n,
    );
    yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_entitlement, {
        synzaCustomerId,
        purchaseId,
        synzaFeatureId: flag.id,
      }),
    );
    assert.deepStrictEqual(yield* check(ctx, target), {
      allowed: true,
      balance: { remaining: 2n },
    });
    const competing = yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const other = yield* tx.insert(app.synza_customer, { customerId: "bob" });
        return yield* tx.insert(app.synza_entitlement, {
          synzaCustomerId: other.id,
          purchaseId,
          synzaFeatureId,
          limit,
          balance: 0n,
        });
      }),
    );
    const rows = db.all(app.synza_entitlement.orderBy("id"));
    const before = yield* rows;
    const expected = { _tag: "InvalidEntitlementSource", entitlementId: competing.id } as const;
    assert.include(yield* Effect.flip(check(ctx, target)), expected);
    assert.include(yield* Effect.flip(report(ctx, target)), expected);
    assert.deepStrictEqual(yield* rows, before);
  }),
);

// @lat: [[allowance#Decision evidence]]
it.effect("rejects another Customer's claim on the same purchased Boolean Feature", () =>
  Effect.gen(function* () {
    const { db, grantCredits, flag } = yield* fixture;
    const ctx = { db, tables: app, plans: [] };
    const target = { customerId: "alice", featureId: "access" };
    const { synzaCustomerId, purchaseId } = yield* grantCredits(new Date(0), 2n);
    const claim = { purchaseId, synzaFeatureId: flag.id };
    yield* billingTransaction(db, (tx) =>
      tx.insert(app.synza_entitlement, { ...claim, synzaCustomerId }),
    );
    assert.deepStrictEqual(yield* check(ctx, target), { allowed: true, balance: null });
    assert.deepStrictEqual(yield* report(ctx, target), { success: true, consumed: null });

    const competing = yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const other = yield* tx.insert(app.synza_customer, { customerId: "bob" });
        return yield* tx.insert(app.synza_entitlement, { ...claim, synzaCustomerId: other.id });
      }),
    );
    const rows = db.all(app.synza_entitlement.orderBy("id"));
    const before = yield* rows;
    const expected = { _tag: "InvalidEntitlementSource", entitlementId: competing.id } as const;
    assert.include(yield* Effect.flip(check(ctx, target)), expected);
    assert.include(yield* Effect.flip(report(ctx, target)), expected);
    assert.deepStrictEqual(yield* rows, before);
  }),
);

// @lat: [[customer#Customer summaries]]
it.effect(
  "keeps separate purchases and exhausted units without exposing source or reset fields",
  () =>
    Effect.gen(function* () {
      const { db, synzaCustomerId, planVersionId, flag, credit, read } = yield* fixture;
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          for (const balance of [0n, 7n]) {
            const { id: purchaseId } = yield* tx.insert(app.synza_purchase, {
              quantity: 1n,
              interaction: "interactive",
              route: "direct",
              synzaCustomerId,
              planVersionId,
              acceptedAt: now,
            });
            yield* tx.insert(app.synza_entitlement, {
              synzaCustomerId,
              purchaseId,
              synzaFeatureId: flag.id,
            });
            yield* tx.insert(app.synza_entitlement, {
              synzaCustomerId,
              purchaseId,
              synzaFeatureId: credit.id,
              limit: 10n,
              balance,
            });
          }
        }),
      );
      const summaries = yield* read;
      assert.sameDeepMembers(summaries, [
        { featureId: "access", kind: "boolean" },
        { featureId: "access", kind: "boolean" },
        { featureId: "credits", kind: "metered", limit: 10n, remaining: 0n },
        { featureId: "credits", kind: "metered", limit: 10n, remaining: 7n },
      ]);
      // @lat: [[allowance#Atomic acceptance]]
      // A price that no longer decodes cannot invalidate accepted grants.
      yield* billingTransaction(db, (tx) =>
        tx.update(app.synza_plan_version, planVersionId, { prices: [] }),
      );
      assert.sameDeepMembers(yield* read, summaries);
    }),
);

// @lat: [[purchase#Grant access or units]]
it.effect(
  "uses the accepted Purchase grant from its effective start without Catalog reconstruction",
  () =>
    Effect.gen(function* () {
      const { db, synzaCustomerId, planVersionId, credit, read } = yield* fixture;
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          const row = yield* tx.insert(app.synza_purchase, {
            quantity: 2n,
            interaction: "interactive",
            route: "direct",
            synzaCustomerId,
            planVersionId,
            acceptedAt: now,
          });
          yield* tx.insert(app.synza_entitlement, {
            synzaCustomerId,
            purchaseId: row.id,
            synzaFeatureId: credit.id,
            limit: 20n,
            balance: 0n,
          });
          const [term] = yield* tx.all(
            app.synza_plan_feature.where({ planVersionId, synzaFeatureId: credit.id }),
          );
          yield* tx.delete(app.synza_plan_feature, term.id);
        }),
      );
      const before = yield* billingTransaction(db, (tx) =>
        entitlementSummaries(tx, app, [synzaCustomerId], [], new Date(now.getTime() - 1)),
      );
      assert.isFalse(before.has(synzaCustomerId));
      assert.deepStrictEqual(yield* read, [
        { featureId: "credits", kind: "metered", limit: 20n, remaining: 0n },
      ]);
    }),
);

// @lat: [[entitlement#Check Feature access]]
it.effect("uses accepted eligibility and stops access at the cutoff and after assignment end", () =>
  Effect.gen(function* () {
    const { db, synzaCustomerId, paidId, flag, read } = yield* fixture;
    const assignment = yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const row = yield* tx.insert(app.synza_subscription, {
          synzaCustomerId,
          planVersionId: paidId,
          billingInterval: "month",
          billingIntervalCount: 1,
          phase: "accepted",
          eligibility: "eligible",
          activatedAt: new Date(now.getTime() + 1),
        });
        yield* tx.insert(app.synza_entitlement, {
          synzaCustomerId,
          subscriptionId: row.id,
          synzaFeatureId: flag.id,
        });
        return row;
      }),
    );
    const update = (
      fields: Partial<
        Pick<typeof assignment, "eligibility" | "accessEndsAt" | "endedAt" | "activatedAt">
      >,
    ) => billingTransaction(db, (tx) => tx.update(app.synza_subscription, assignment.id, fields));
    const beforeActivation = yield* read;
    assert.deepStrictEqual(beforeActivation, []);
    yield* update({ activatedAt: now, accessEndsAt: new Date(now.getTime() + 1) });
    const active = yield* read;
    assert.deepStrictEqual(active, [{ featureId: "access", kind: "boolean" }]);
    yield* update({ eligibility: "ineligible" });
    const ineligible = yield* read;
    assert.deepStrictEqual(ineligible, []);
    yield* update({ eligibility: "eligible", accessEndsAt: now });
    const atCutoff = yield* read;
    assert.deepStrictEqual(atCutoff, []);
    yield* update({ accessEndsAt: null, endedAt: now });
    const ended = yield* read;
    assert.deepStrictEqual(ended, []);
  }),
);

// @lat: [[entitlement#Check Feature access]]
for (const [scenario, field] of [
  ["duplicate assignment allocation", "synzaFeatureId"],
  ["missing eligibility", "eligibility"],
  ["missing activation", "activatedAt"],
] as const) {
  it.effect(`rejects ${scenario}`, () =>
    Effect.gen(function* () {
      const { db, synzaCustomerId, freeId, flag, read } = yield* fixture;
      const ids = yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          const assignment = yield* tx.insert(app.synza_subscription, {
            synzaCustomerId,
            planVersionId: freeId,
            phase: "accepted",
            eligibility: scenario === "missing eligibility" ? null : "eligible",
            activatedAt: scenario === "missing activation" ? null : now,
          });
          const allocation = {
            synzaCustomerId,
            subscriptionId: assignment.id,
            synzaFeatureId: flag.id,
          };
          const first = yield* tx.insert(app.synza_entitlement, allocation);
          if (scenario === "duplicate assignment allocation") {
            const second = yield* tx.insert(app.synza_entitlement, allocation);
            return [first.id, second.id];
          }
          return [first.id];
        }),
      );
      const error = yield* Effect.flip(read);
      assert.ok(error._tag === "InvalidEntitlementSource");
      assert.include(ids, error.entitlementId);
      assert.strictEqual(error.field, field);
      if (scenario === "duplicate assignment allocation")
        assert.match(error.message, /one allocation/);
    }),
  );
}

// @lat: [[entitlement#Check Feature access]]
for (const [scenario, field] of [
  ["missing", "subscriptionId/purchaseId"],
  ["dual", "subscriptionId/purchaseId"],
  ["unaccepted", "acceptedAt"],
  ["foreign", "synzaCustomerId"],
  ["dangling", "purchaseId"],
] as const) {
  it.effect(`rejects ${scenario} allocation evidence`, () =>
    Effect.gen(function* () {
      const { db, synzaCustomerId, planVersionId, freeId, flag, credit, read } = yield* fixture;
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          let purchaseSynzaCustomerId = synzaCustomerId;
          if (scenario === "foreign") {
            const other = yield* tx.insert(app.synza_customer, { customerId: "bob" });
            purchaseSynzaCustomerId = other.id;
          }
          const purchase = yield* tx.insert(app.synza_purchase, {
            quantity: 1n,
            interaction: "interactive",
            route: "direct",
            synzaCustomerId: purchaseSynzaCustomerId,
            planVersionId,
            acceptedAt: scenario === "unaccepted" ? null : now,
          });
          if (scenario === "dual") {
            const assignment = yield* tx.insert(app.synza_subscription, {
              synzaCustomerId,
              planVersionId: freeId,
              phase: "accepted",
              eligibility: "eligible",
              activatedAt: now,
            });
            yield* tx.insert(app.synza_entitlement, {
              synzaCustomerId,
              synzaFeatureId: flag.id,
              purchaseId: purchase.id,
              subscriptionId: assignment.id,
            });
            return;
          }
          const allocation = {
            synzaCustomerId,
            synzaFeatureId: credit.id,
            limit: 10n,
            balance: 5n,
            purchaseId: scenario === "missing" ? null : purchase.id,
          };
          yield* tx.insert(app.synza_entitlement, allocation);
          if (scenario === "dangling") yield* tx.delete(app.synza_purchase, purchase.id);
        }),
      );
      const rows = db.all(app.synza_entitlement);
      const before = yield* rows;
      assert.lengthOf(before, 1);
      const expected = {
        _tag: "InvalidEntitlementSource",
        entitlementId: before[0].id,
        field,
      } as const;
      const ctx = { db, tables: app, plans: [] };
      const target = { customerId: "alice", featureId: scenario === "dual" ? "access" : "credits" };
      assert.include(yield* Effect.flip(read), expected);
      assert.include(yield* Effect.flip(check(ctx, target)), expected);
      assert.deepStrictEqual(yield* rows, before);
      assert.include(yield* Effect.flip(report(ctx, target)), expected);
      assert.deepStrictEqual(yield* rows, before);
    }),
  );
}

// @lat: [[allowance#Stored period marker]]
for (const [fields, field] of [
  [{ limit: 10n, balance: 11n }, "balance"],
  [{ limit: 10n, balance: -1n }, "balance"],
  [{ limit: 0n, balance: 0n }, "limit"],
  [{ limit: -1n, balance: 0n }, "limit"],
  [{ limit: BigInt(Number.MAX_SAFE_INTEGER) + 1n, balance: 0n }, "limit"],
  [{ limit: 10n, balance: null }, "balance"],
  [{ limit: 10n, balance: 5n, nextResetAt: now }, "nextResetAt"],
  [{ limit: null, balance: 0n }, "balance"],
] as const) {
  it.effect(
    `rejects purchase accounting: limit ${fields.limit}, balance ${fields.balance}, reset ${"nextResetAt" in fields}`,
    () =>
      Effect.gen(function* () {
        const { db, synzaCustomerId, planVersionId, flag, credit, read } = yield* fixture;
        const allocation = yield* billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            const purchase = yield* tx.insert(app.synza_purchase, {
              quantity: 1n,
              interaction: "interactive",
              route: "direct",
              synzaCustomerId,
              planVersionId,
              acceptedAt: now,
            });
            return yield* tx.insert(app.synza_entitlement, {
              synzaCustomerId,
              purchaseId: purchase.id,
              synzaFeatureId: fields.limit === null ? flag.id : credit.id,
              ...fields,
            });
          }),
        );
        const error = yield* Effect.flip(read);
        assert.ok(error._tag === "InvalidEntitlementAccounting");
        assert.strictEqual(error.entitlementId, allocation.id);
        assert.strictEqual(error.field, field);
        if (fields.balance === 11n) assert.match(error.message, /zero.*limit/);
      }),
  );
}
