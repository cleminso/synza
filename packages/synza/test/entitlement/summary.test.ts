import { assert, it } from "@effect/vitest";
import { Effect, Result } from "effect";

import { feature, plan } from "synza/catalog";

import { retainCatalog } from "#catalog/retention.ts";
import { entitlementSummaries } from "#entitlement/summary.ts";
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
const accessPack = plan({ id: "access-pack", prices: [{ amount: 1 }], includes: [access()] });
const paid = plan({ id: "paid", prices: [{ amount: 1, interval: "month" }], includes: [access()] });
const now = new Date("2025-04-10T00:00:00Z");

const fixture = Effect.gen(function* () {
  const db = yield* database;
  const retained = yield* retainCatalog(db, app, [pack, free, accessPack, paid], "usd");
  const [purchase, recurring, accessOnly, monthly] = retained.map(Result.getOrThrow);
  const [flag, credit] = yield* db.all(app.synza_feature.orderBy("featureId"));
  const customer = yield* billingTransaction(db, (tx) =>
    tx.insert(app.synza_customer, { customerId: "alice" }),
  );
  const customerId = customer.id;
  const read = billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const rows = yield* tx.all(app.synza_subscription.where({ customerId }));
      return yield* entitlementSummaries(tx, app, customerId, rows, now);
    }),
  );
  return {
    db,
    customerId,
    read,
    flag,
    credit,
    planVersionId: purchase.planVersionId,
    freeId: recurring.planVersionId,
    accessPackId: accessOnly.planVersionId,
    paidId: monthly.planVersionId,
  };
});

// @lat: [[customer#Customer summaries]]
it.effect(
  "keeps separate purchases and exhausted units without exposing source or reset fields",
  () =>
    Effect.gen(function* () {
      const { db, customerId, planVersionId, flag, credit, read } = yield* fixture;
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          for (const balance of [0n, 7n]) {
            const { id: purchaseId } = yield* tx.insert(app.synza_purchase, {
              quantity: 1n,
              interaction: "interactive",
              customerId,
              planVersionId,
              acceptedAt: now,
            });
            yield* tx.insert(app.synza_entitlement, { customerId, purchaseId, featureId: flag.id });
            yield* tx.insert(app.synza_entitlement, {
              customerId,
              purchaseId,
              featureId: credit.id,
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

// @lat: [[entitlement#Check Feature access]]
it.effect("uses accepted eligibility and stops access at the cutoff and after assignment end", () =>
  Effect.gen(function* () {
    const { db, customerId, paidId, flag, read } = yield* fixture;
    const assignment = yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const row = yield* tx.insert(app.synza_subscription, {
          customerId,
          planVersionId: paidId,
          billingInterval: "month",
          billingIntervalCount: 1,
          phase: "accepted",
          eligibility: "eligible",
          activatedAt: new Date(now.getTime() + 1),
        });
        yield* tx.insert(app.synza_entitlement, {
          customerId,
          subscriptionId: row.id,
          featureId: flag.id,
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
  ["duplicate assignment allocation", "featureId"],
  ["missing eligibility", "eligibility"],
  ["missing activation", "activatedAt"],
] as const) {
  it.effect(`rejects ${scenario}`, () =>
    Effect.gen(function* () {
      const { db, customerId, freeId, flag, read } = yield* fixture;
      const ids = yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          const assignment = yield* tx.insert(app.synza_subscription, {
            customerId,
            planVersionId: freeId,
            phase: "accepted",
            eligibility: scenario === "missing eligibility" ? null : "eligible",
            activatedAt: scenario === "missing activation" ? null : now,
          });
          const allocation = { customerId, subscriptionId: assignment.id, featureId: flag.id };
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
  ["foreign", "customerId"],
  ["duplicate", "featureId"],
  ["wrong version", "featureId"],
  ["ambiguous inclusion", "featureId"],
] as const) {
  it.effect(`rejects ${scenario} allocation evidence`, () =>
    Effect.gen(function* () {
      const { db, customerId, planVersionId, freeId, accessPackId, flag, credit, read } =
        yield* fixture;
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          let owner = customerId;
          if (scenario === "foreign") {
            const other = yield* tx.insert(app.synza_customer, { customerId: "bob" });
            owner = other.id;
          }
          const purchase = yield* tx.insert(app.synza_purchase, {
            quantity: 1n,
            interaction: "interactive",
            customerId: owner,
            planVersionId: scenario === "wrong version" ? accessPackId : planVersionId,
            acceptedAt: scenario === "unaccepted" ? null : now,
          });
          if (scenario === "dual") {
            const assignment = yield* tx.insert(app.synza_subscription, {
              customerId,
              planVersionId: freeId,
              phase: "accepted",
              eligibility: "eligible",
              activatedAt: now,
            });
            yield* tx.insert(app.synza_entitlement, {
              customerId,
              featureId: flag.id,
              purchaseId: purchase.id,
              subscriptionId: assignment.id,
            });
            return;
          }
          const allocation = {
            customerId,
            featureId: credit.id,
            limit: 10n,
            balance: 5n,
            purchaseId: scenario === "missing" ? null : purchase.id,
          };
          yield* tx.insert(app.synza_entitlement, allocation);
          if (scenario === "duplicate") yield* tx.insert(app.synza_entitlement, allocation);
          if (scenario === "ambiguous inclusion")
            yield* tx.insert(app.synza_plan_feature, {
              planVersionId,
              featureId: credit.id,
              limit: 10n,
            });
        }),
      );
      const error = yield* Effect.flip(read);
      assert.ok(error._tag === "InvalidEntitlementSource");
      assert.strictEqual(error.field, field);
    }),
  );
}

// @lat: [[allowance#Stored period marker]]
for (const [fields, field] of [
  [{ limit: 10n, balance: 11n }, "balance"],
  [{ limit: 10n, balance: -1n }, "balance"],
  [{ limit: 11n, balance: 5n }, "limit"],
  [{ limit: 10n, balance: null }, "balance"],
  [{ limit: 10n, balance: 5n, nextResetAt: now }, "nextResetAt"],
  [{ limit: null, balance: 0n }, "balance"],
] as const) {
  it.effect(
    `rejects purchase accounting: limit ${fields.limit}, balance ${fields.balance}, reset ${"nextResetAt" in fields}`,
    () =>
      Effect.gen(function* () {
        const { db, customerId, planVersionId, flag, credit, read } = yield* fixture;
        const allocation = yield* billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            const purchase = yield* tx.insert(app.synza_purchase, {
              quantity: 1n,
              interaction: "interactive",
              customerId,
              planVersionId,
              acceptedAt: now,
            });
            return yield* tx.insert(app.synza_entitlement, {
              customerId,
              purchaseId: purchase.id,
              featureId: fields.limit === null ? flag.id : credit.id,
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
