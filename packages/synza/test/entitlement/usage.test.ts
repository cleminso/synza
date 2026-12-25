import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";
import { getCustomer } from "#customer/read.ts";
import { check, report } from "#entitlement/usage.ts";

import { free } from "../customer/free.ts";
import { customerReadContext, saveCustomer, seedAllocation } from "../customer/save.ts";
import { app, database } from "../jazz/memory.ts";

const target = { customerId: "org", featureId: "credits" };
const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const access = feature({ id: "access", kind: "boolean" });
const flags = plan({ id: "flags", default: true, group: "flags", includes: [access()] });
const extra = { ...free, id: "extra", group: "extra" };
const setup = Effect.gen(function* () {
  const db = yield* database;
  const catalog = prepareCatalog([free, flags], "usd");
  for (const entry of catalog.entries) {
    yield* acceptVersion(db, app, entry, catalog.currency);
  }
  const customer = yield* saveCustomer(db, app, { id: "org" });
  yield* seedAllocation(db, app, customer.id, free.id);
  yield* seedAllocation(db, app, customer.id, flags.id);
  return db;
});

// @lat: [[allowance#Decision evidence]]
it.effect("uses recurring access and funding without evaluating unrelated Purchase claims", () =>
  Effect.gen(function* () {
    const db = yield* setup;
    const ctx = { db, tables: app, plans: [] };
    const flag = { ...target, featureId: "access" };
    const [{ synzaCustomerId }] = yield* db.all(app.synza_entitlement);
    const pack = plan({
      id: "pack",
      prices: [{ amount: 1 }],
      includes: [credits({ limit: 5 }), access()],
    });
    const catalog = prepareCatalog([pack], "usd");
    const { planVersionId } = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    const features = yield* db.all(app.synza_feature);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const { id: purchaseId } = yield* tx.insert(app.synza_purchase, {
          synzaCustomerId,
          planVersionId,
          quantity: 1n,
          interaction: "interactive",
          route: "direct",
          acceptedAt: new Date(0),
        });
        for (const feature of features) {
          const limit = feature.kind === "metered" ? 5n : null;
          const grant = {
            synzaCustomerId,
            synzaFeatureId: feature.id,
            limit,
            balance: limit,
          };
          yield* tx.insert(app.synza_entitlement, { ...grant, purchaseId });
          // A missing source must fail only when purchased evidence is needed.
          yield* tx.insert(app.synza_entitlement, grant);
        }
      }),
    );
    const read = db.all(app.synza_entitlement.orderBy("id"));
    const purchases = db.all(app.synza_purchase);
    const before = yield* read;
    const originalPurchases = yield* purchases;
    const recurring = before.find((row) => row.subscriptionId !== null && row.limit !== null);
    assert.isDefined(recurring);
    const unchanged = before.filter((row) => row.id !== recurring.id);
    assert.deepStrictEqual(yield* check(ctx, flag), { allowed: true, balance: null });
    assert.deepStrictEqual(yield* report(ctx, flag), { success: true, consumed: null });
    assert.deepStrictEqual(yield* read, before);
    assert.deepStrictEqual(yield* report(ctx, { ...target, amount: 10 }), {
      success: true,
      consumed: 10n,
    });
    const exhausted = yield* read;
    assert.deepStrictEqual(
      exhausted.filter((row) => row.id !== recurring.id),
      unchanged,
    );
    assert.deepStrictEqual(yield* purchases, originalPurchases);
    assert.deepStrictEqual(
      exhausted.filter((row) => row.limit === 10n).map((row) => row.balance),
      [0n],
    );
    assert.strictEqual((yield* Effect.flip(report(ctx, target)))._tag, "InvalidEntitlementSource");
    assert.deepStrictEqual(yield* read, exhausted);
    yield* TestClock.adjust("1 day");
    assert.strictEqual((yield* Effect.flip(check(ctx, target)))._tag, "InvalidEntitlementSource");
    assert.deepStrictEqual(yield* report(ctx, target), { success: true, consumed: 1n });
    const afterReset = yield* read;
    assert.strictEqual(afterReset.find((row) => row.limit === 10n)?.balance, 9n);
    assert.deepStrictEqual(
      afterReset.filter((row) => row.id !== recurring.id),
      unchanged,
    );
    assert.deepStrictEqual(yield* purchases, originalPurchases);
  }),
);

// @lat: [[allowance#Allocation ordering]]
it.effect("spends by reset and start, then by Entitlement ID for ties and purchases", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const max = Number.MAX_SAFE_INTEGER;
    const pack = plan({ id: "pack", prices: [{ amount: 1 }], includes: [credits({ limit: max })] });
    const weekly = plan({
      id: "weekly",
      prices: [{ amount: 1, interval: "month" }],
      includes: [credits({ limit: 2, reset: "week" })],
    });
    const later = { ...weekly, id: "later" };
    const catalog = prepareCatalog([pack, weekly, later, free, extra], "usd");
    const [purchase, paid, delayed] = yield* Effect.forEach(catalog.entries, (entry) =>
      acceptVersion(db, app, entry, catalog.currency),
    );
    yield* TestClock.adjust("6 days");
    const customer = yield* saveCustomer(db, app, { id: "org" });
    yield* seedAllocation(db, app, customer.id, free.id);
    yield* seedAllocation(db, app, customer.id, extra.id);
    const synzaCustomerId = customer.id;
    const [{ id: synzaFeatureId }] = yield* db.all(app.synza_feature);
    const day = 86400000;
    // The earlier period must win even when both ID and insertion order favor the daily grants.
    const earlier = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const laterReset = "00000000-0000-4000-8000-000000000001";
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        for (const [planVersionId, activatedAt, id] of [
          [delayed.planVersionId, new Date(day), laterReset],
          [paid.planVersionId, new Date(0), earlier],
        ] as const) {
          const assignment = yield* tx.insert(app.synza_subscription, {
            synzaCustomerId,
            planVersionId,
            phase: "accepted",
            eligibility: "eligible",
            activatedAt,
            billingInterval: "month",
            billingIntervalCount: 1,
          });
          yield* tx.insert(
            app.synza_entitlement,
            {
              synzaCustomerId,
              subscriptionId: assignment.id,
              synzaFeatureId,
              limit: 2n,
              balance: 2n,
              resetInterval: "week",
              nextResetAt: new Date(activatedAt.getTime() + 7 * day),
            },
            { id },
          );
        }
        // Purchase IDs and insertion order both oppose Entitlement ID order.
        for (const [purchaseId, id] of [
          ["10000000-0000-4000-8000-000000000001", "40000000-0000-4000-8000-000000000004"],
          ["20000000-0000-4000-8000-000000000002", "30000000-0000-4000-8000-000000000003"],
        ] as const) {
          yield* tx.insert(
            app.synza_purchase,
            {
              synzaCustomerId,
              planVersionId: purchase.planVersionId,
              quantity: 1n,
              interaction: "interactive",
              route: "direct",
              acceptedAt: new Date(0),
            },
            { id: purchaseId },
          );
          yield* tx.insert(
            app.synza_entitlement,
            {
              synzaCustomerId,
              purchaseId,
              synzaFeatureId,
              limit: BigInt(max),
              balance: BigInt(max),
            },
            { id },
          );
        }
      }),
    );
    const read = db.all(app.synza_entitlement.orderBy("id"));
    const initialAccess = yield* check(
      { db, tables: app, plans: [] },
      { ...target, required: max },
    );
    assert.deepStrictEqual(initialAccess, {
      allowed: true,
      balance: { remaining: 2n * BigInt(max) + 24n },
    });
    const firstReport = yield* report({ db, tables: app, plans: [] }, { ...target, amount: 7 });
    assert.deepStrictEqual(firstReport, { success: true, consumed: 7n });
    const first = yield* read;
    const balances = (rows: typeof first, limit: bigint) =>
      rows.filter((row) => row.limit === limit).map((row) => row.balance);
    assert.strictEqual(first.find((row) => row.id === earlier)?.balance, 0n);
    assert.strictEqual(first.find((row) => row.id === laterReset)?.balance, 2n);
    assert.deepStrictEqual(balances(first, 10n), [5n, 10n]);
    const secondReport = yield* report({ db, tables: app, plans: [] }, { ...target, amount: 20 });
    assert.deepStrictEqual(secondReport, { success: true, consumed: 20n });
    const after = yield* read;
    assert.deepStrictEqual(balances(after, 10n), [0n, 0n]);
    assert.deepStrictEqual(balances(after, BigInt(max)), [BigInt(max) - 3n, BigInt(max)]);
    yield* TestClock.adjust("1 day");
    const afterReset = yield* check({ db, tables: app, plans: [] }, target);
    assert.deepStrictEqual(afterReset, {
      allowed: true,
      balance: { remaining: 2n * BigInt(max) + 19n },
    });
  }),
);

// @lat: [[allowance#Atomic acceptance]]
it.effect("a failed second deduction rolls back both the first deduction and its due reset", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const plans = [free, extra];
    const catalog = prepareCatalog(plans, "usd");
    for (const entry of catalog.entries) {
      yield* acceptVersion(db, app, entry, catalog.currency);
    }
    const customer = yield* saveCustomer(db, app, { id: "org" });
    yield* seedAllocation(db, app, customer.id, free.id);
    yield* seedAllocation(db, app, customer.id, extra.id);
    yield* report({ db, tables: app, plans: [] }, { ...target, amount: 12 });
    const read = db.all(app.synza_entitlement.orderBy("id"));
    const before = yield* read;
    yield* TestClock.adjust("1 day");
    const failure = new JazzError({ operation: "update", cause: "storage unavailable" });
    const failing: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction((tx) =>
          body({
            ...tx,
            update: (table, id, changes) =>
              id === before[1].id ? Effect.fail(failure) : tx.update(table, id, changes),
          }),
        ),
    };
    const error = yield* Effect.flip(
      report({ db: failing, tables: app, plans: [] }, { ...target, amount: 11 }),
    );
    assert.deepInclude(error, { _tag: "JazzError", operation: "update" });
    const after = yield* read;
    assert.deepStrictEqual(after, before);
  }),
);

// @lat: [[allowance#Uncertain acceptance]]
it.effect("a lost confirmation does not replay the deduction or identify a later call", () =>
  Effect.gen(function* () {
    const db = yield* setup;
    const lost: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db
          .serializableTransaction(body)
          .pipe(
            Effect.andThen(
              Effect.fail(
                new JazzError({ operation: "serializableTransaction", cause: "response lost" }),
              ),
            ),
          ),
    };
    const input = { ...target, amount: 3 };
    const error = yield* Effect.flip(report({ db: lost, tables: app, plans: [] }, input));
    assert.strictEqual(error._tag, "AcceptanceUnknown");
    const afterLostConfirmation = yield* check({ db, tables: app, plans: [] }, target);
    assert.deepStrictEqual(afterLostConfirmation, { allowed: true, balance: { remaining: 7n } });
    const laterReport = yield* report({ db, tables: app, plans: [] }, input);
    assert.deepStrictEqual(laterReport, { success: true, consumed: 3n });
    const afterLaterReport = yield* check({ db, tables: app, plans: [] }, target);
    assert.deepStrictEqual(afterLaterReport, { allowed: true, balance: { remaining: 4n } });
  }),
);

// @lat: [[entitlement#Check Feature access]]
it.effect("rejects a grant linked to another Customer's assignment without deducting", () =>
  Effect.gen(function* () {
    const db = yield* setup;
    const [credit] = yield* db.all(app.synza_feature.where({ featureId: "credits" }));
    const [grant] = yield* db.all(app.synza_entitlement.where({ synzaFeatureId: credit.id }));
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const other = yield* tx.insert(app.synza_customer, { customerId: "other" });
        yield* tx.update(app.synza_entitlement, grant.id, { synzaCustomerId: other.id });
      }),
    );
    const foreign = yield* check(
      { db, tables: app, plans: [] },
      { ...target, customerId: "other" },
    );
    assert.deepStrictEqual(foreign, { allowed: false, balance: null });
    const expected = {
      _tag: "InvalidEntitlementSource",
      entitlementId: grant.id,
      field: "synzaCustomerId",
    } as const;
    const checkError = yield* Effect.flip(check({ db, tables: app, plans: [] }, target));
    const reportError = yield* Effect.flip(report({ db, tables: app, plans: [] }, target));
    assert.deepInclude(checkError, expected);
    assert.deepInclude(reportError, expected);
    const [after] = yield* db.all(app.synza_entitlement.where({ id: grant.id }));
    assert.strictEqual(after.balance, grant.balance);
  }),
);

// @lat: [[allowance#Atomic acceptance]]
it.effect("skips ended terms without removing historical grants", () =>
  Effect.gen(function* () {
    const db = yield* setup;
    const catalog = prepareCatalog([extra], "usd");
    yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    const [customer] = yield* db.all(app.synza_customer);
    const assignment = yield* seedAllocation(db, app, customer.id, extra.id);
    const [term] = yield* db.all(
      app.synza_plan_feature.where({ planVersionId: assignment.planVersionId }),
    );
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        yield* tx.update(app.synza_subscription, assignment.id, { endedAt: new Date(0) });
        yield* tx.delete(app.synza_plan_feature, term.id);
      }),
    );
    assert.deepStrictEqual((yield* check({ db, tables: app, plans: [] }, target)).balance, {
      remaining: 10n,
    });
    assert.deepStrictEqual(yield* report({ db, tables: app, plans: [] }, target), {
      success: true,
      consumed: 1n,
    });
    const summary = yield* getCustomer(customerReadContext(db, app), { id: "org" });
    assert.lengthOf(summary?.entitlements ?? [], 2);
    assert.lengthOf(
      yield* db.all(app.synza_entitlement.where({ subscriptionId: assignment.id })),
      1,
    );
  }),
);

// @lat: [[entitlement#Check Feature access]]
for (const defect of ["missing inclusion", "duplicate inclusion"]) {
  it.effect(`uses accepted grants despite a ${defect} and respects suspension`, () =>
    Effect.gen(function* () {
      const db = yield* setup;
      const catalog = prepareCatalog([extra], "usd");
      yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
      const [customer] = yield* db.all(app.synza_customer);
      const assignment = yield* seedAllocation(db, app, customer.id, extra.id);
      const { planVersionId } = assignment;
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_subscription, assignment.id, { eligibility: "ineligible" });
          const [inclusion] = yield* tx.all(app.synza_plan_feature.where({ planVersionId }));
          if (defect === "missing inclusion")
            yield* tx.delete(app.synza_plan_feature, inclusion.id);
          else
            yield* tx.insert(app.synza_plan_feature, {
              planVersionId,
              synzaFeatureId: inclusion.synzaFeatureId,
              limit: 10n,
              resetInterval: "day",
            });
        }),
      );
      const read = db.all(app.synza_entitlement.orderBy("id"));
      const before = yield* read;
      const ctx = { db, tables: app, plans: [] };
      assert.deepStrictEqual(yield* check(ctx, target), {
        allowed: true,
        balance: { remaining: 10n },
      });
      assert.deepStrictEqual(yield* report(ctx, { ...target, amount: 11 }), {
        success: false,
        consumed: 0n,
      });
      assert.deepStrictEqual(yield* read, before);
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_subscription, assignment.id, { eligibility: "eligible" }),
      );
      yield* TestClock.adjust("1 day");
      assert.deepStrictEqual(yield* check(ctx, target), {
        allowed: true,
        balance: { remaining: 20n },
      });
      assert.deepStrictEqual(yield* report(ctx, { ...target, amount: 12 }), {
        success: true,
        consumed: 12n,
      });
      const summary = yield* getCustomer(customerReadContext(db, app), { id: "org" });
      assert.strictEqual(
        summary?.entitlements.reduce(
          (sum, row) => (row.kind === "metered" ? sum + row.remaining : sum),
          0n,
        ),
        8n,
      );
    }),
  );
}

// @lat: [[entitlement#Grant allocations]]
it.effect("a changed inclusion cannot alter the granted limit or reset schedule", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const catalog = prepareCatalog([free], "usd");
    const { planVersionId } = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    yield* saveCustomer(db, app, { id: "org" }, catalog);
    const ctx = { db, tables: app, plans: [] };
    assert.deepStrictEqual(yield* report(ctx, { ...target, amount: 8 }), {
      success: true,
      consumed: 8n,
    });
    const [inclusion] = yield* db.all(app.synza_plan_feature.where({ planVersionId }));
    yield* db.serializableTransaction((tx) =>
      tx.update(app.synza_plan_feature, inclusion.id, { limit: 50n, resetInterval: "week" }),
    );
    yield* TestClock.adjust("1 day");
    assert.deepStrictEqual(yield* check(ctx, { ...target, required: 11 }), {
      allowed: false,
      balance: { remaining: 10n },
    });
    assert.deepStrictEqual(yield* report(ctx, { ...target, amount: 9 }), {
      success: true,
      consumed: 9n,
    });
    const customer = yield* getCustomer(customerReadContext(db, app), { id: "org" });
    assert.deepStrictEqual(customer?.entitlements, [
      {
        featureId: "credits",
        kind: "metered",
        limit: 10n,
        remaining: 1n,
        resetInterval: "day",
        resetAt: new Date(2 * 86_400_000),
      },
    ]);
  }),
);

// @lat: [[allowance#Stored period marker]]
it.effect(
  "rejects future accounting, skips it only while ineligible and preserves consumption on restoration",
  () =>
    Effect.gen(function* () {
      const db = yield* setup;
      const [credit] = yield* db.all(app.synza_feature.where({ featureId: "credits" }));
      const [row] = yield* db.all(app.synza_entitlement.where({ synzaFeatureId: credit.id }));
      assert.isNotNull(row.subscriptionId);
      const subscriptionId = row.subscriptionId;
      const future = { balance: 4n, nextResetAt: new Date(2 * 86400000) };
      yield* db.serializableTransaction((tx) => tx.update(app.synza_entitlement, row.id, future));
      const spend = report({ db, tables: app, plans: [] }, target);
      const error = yield* Effect.flip(spend);
      assert.include(error, {
        _tag: "InvalidAllowancePeriod",
        entitlementId: row.id,
        field: "nextResetAt",
      });
      assert.match(error.message, /clock/);
      const eligibility = (eligibility: "eligible" | "ineligible") =>
        db.serializableTransaction((tx) =>
          tx.update(app.synza_subscription, subscriptionId, { eligibility }),
        );
      yield* eligibility("ineligible");
      const ineligibleReport = yield* spend;
      assert.deepStrictEqual(ineligibleReport, { success: false, consumed: 0n });
      const entitlements = yield* db.all(
        app.synza_entitlement.where({ synzaFeatureId: credit.id }),
      );
      assert.deepStrictEqual(entitlements, [{ ...row, ...future }]);
      yield* TestClock.adjust("1 day");
      yield* eligibility("eligible");
      const restoredReport = yield* spend;
      assert.deepStrictEqual(restoredReport, { success: true, consumed: 1n });
      const restoredAccess = yield* check({ db, tables: app, plans: [] }, target);
      assert.deepStrictEqual(restoredAccess, { allowed: true, balance: { remaining: 3n } });
    }),
);

// @lat: [[entitlement#Check Feature access]]
it.effect("distinguishes declared, unknown, missing and retained access", () =>
  Effect.gen(function* () {
    const db = yield* database;
    yield* saveCustomer(db, app, { id: "org" });
    const declared = yield* check({ db, tables: app, plans: [free] }, target);
    assert.deepStrictEqual(declared, { allowed: false, balance: null });
    const unknown = yield* Effect.flip(check({ db, tables: app, plans: [] }, target));
    assert.include(unknown, { _tag: "UnknownFeature", field: "featureId", featureId: "credits" });
    assert.match(unknown.message, /\bdeclared\b/i);
    assert.match(unknown.message, /\bretained\b/i);
    const missing = yield* Effect.flip(
      check({ db, tables: app, plans: [free] }, { ...target, customerId: "missing" }),
    );
    assert.strictEqual(missing._tag, "MissingCustomer");
    const catalog = prepareCatalog([free], "usd");
    yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    const saved = yield* saveCustomer(db, app, { id: "org" });
    yield* seedAllocation(db, app, saved.id, free.id);
    const retained = yield* check({ db, tables: app, plans: [] }, { ...target, required: 11 });
    assert.deepStrictEqual(retained, { allowed: false, balance: { remaining: 10n } });
  }),
);

// @lat: [[entitlement#Check Feature access]]
it.effect("rejects unexpected fields and identifies invalid values without deductions", () =>
  Effect.gen(function* () {
    const db = yield* setup;
    const read = db.all(app.synza_entitlement.orderBy("id"));
    const before = yield* read;
    for (const [operation, fields, field, correction] of [
      [check, { amount: 2 }, "amount", /remove/i],
      [report, { required: 2 }, "required", /remove/i],
      [report, { amount: 2, extra: true }, "extra", /remove/i],
      [check, { required: 0 }, "required", /positive safe integer/i],
      [report, { amount: 1.5 }, "amount", /positive safe integer/i],
      [check, { customerId: "" }, "customerId", /non-empty string/i],
    ] as const) {
      const input = { ...target, ...fields };
      const error = yield* operation === check
        ? Effect.flip(check({ db, tables: app, plans: [] }, input))
        : Effect.flip(report({ db, tables: app, plans: [] }, input));
      assert.include(error, { _tag: "InvalidUsageInput", field });
      assert.include(error.message, field);
      assert.match(error.message, correction);
    }
    const after = yield* read;
    assert.deepStrictEqual(after, before);
  }),
);

// @lat: [[reportUsage#Reporting scenarios]]
it.effect(
  "checks reserve nothing; repeated reports consume independently through resets and Save",
  () =>
    Effect.gen(function* () {
      const db = yield* setup;
      const spend = report({ db, tables: app, plans: [] }, { ...target, amount: 5 });
      const initialAccess = yield* check({ db, tables: app, plans: [] }, target);
      assert.deepStrictEqual(initialAccess, { allowed: true, balance: { remaining: 10n } });
      for (let i = 0; i < 2; i++) {
        const result = yield* spend;
        assert.deepStrictEqual(result, { success: true, consumed: 5n });
      }
      yield* saveCustomer(db, app, { id: "org" });
      const afterSave = yield* check({ db, tables: app, plans: [] }, target);
      assert.deepStrictEqual(afterSave, { allowed: false, balance: { remaining: 0n } });
      const exhaustedReport = yield* report({ db, tables: app, plans: [] }, target);
      assert.deepStrictEqual(exhaustedReport, { success: false, consumed: 0n });
      yield* TestClock.adjust("3 days");
      const overLimit = yield* report({ db, tables: app, plans: [] }, { ...target, amount: 11 });
      assert.deepStrictEqual(overLimit, { success: false, consumed: 0n });
      const afterReset = yield* report({ db, tables: app, plans: [] }, target);
      assert.deepStrictEqual(afterReset, { success: true, consumed: 1n });
      const customer = yield* getCustomer(customerReadContext(db, app), { id: "org" });
      assert.deepInclude(customer?.entitlements ?? [], {
        featureId: "credits",
        kind: "metered",
        limit: 10n,
        remaining: 9n,
        resetInterval: "day",
        resetAt: new Date(4 * 86400000),
      });
    }),
);

// @lat: [[entitlement#Report access or usage]]
it.effect("validates both quantities even for Boolean access and never charges it", () =>
  Effect.gen(function* () {
    const db = yield* setup;
    const flag = { ...target, featureId: "access" };
    const before = yield* db.all(app.synza_entitlement);
    const checkError = yield* Effect.flip(
      check({ db, tables: app, plans: [] }, { ...flag, required: 2 ** 53 }),
    );
    assert.strictEqual(checkError._tag, "InvalidUsageInput");
    for (const amount of [0, -1, Infinity, 2 ** 53, "1", null]) {
      const reportError = yield* Effect.flip(
        report({ db, tables: app, plans: [] }, { ...flag, amount }),
      );
      assert.strictEqual(reportError._tag, "InvalidUsageInput");
    }
    const access = yield* check({ db, tables: app, plans: [] }, flag);
    assert.deepStrictEqual(access, { allowed: true, balance: null });
    const allowedReport = yield* report({ db, tables: app, plans: [] }, { ...flag, amount: 42 });
    assert.deepStrictEqual(allowedReport, { success: true, consumed: null });
    yield* saveCustomer(db, app, { id: "other" });
    const deniedReport = yield* report(
      { db, tables: app, plans: [] },
      { ...flag, customerId: "other" },
    );
    assert.deepStrictEqual(deniedReport, { success: false, consumed: null });
    const after = yield* db.all(app.synza_entitlement);
    assert.deepStrictEqual(after, before);
  }),
);
