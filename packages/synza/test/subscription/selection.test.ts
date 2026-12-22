import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { plan } from "synza/catalog";

import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";
import { check, report } from "#entitlement/usage.ts";
import { subscribe as executeSubscribe } from "#subscription/subscribe.ts";

import { free, freeSelectionContext } from "../customer/free.ts";
import { saveCustomer, seedAllocation } from "../customer/save.ts";
import { app, database } from "../jazz/memory.ts";

const next = { ...free, id: "next", default: false };
const initial = prepareCatalog([free], "usd");
const catalog = prepareCatalog([next], "usd");
const selection = { customerId: "org", planId: next.id };
const usage = { customerId: "org", featureId: "credits" };
const context = (db: JazzDb) => freeSelectionContext(db, app, catalog);
const setup = Effect.gen(function* () {
  const db = yield* database;
  yield* acceptVersion(db, app, initial.entries[0], initial.currency);
  yield* saveCustomer(db, app, { id: "org" }, initial);
  yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
  yield* report({ db, tables: app, plans: [] }, usage);
  return db;
});

// @lat: [[subscription#New subscriptions#Plan selection]]
it.effect("matches the assigned Plan before its revised Group and replaces by retained Group", () =>
  Effect.gen(function* () {
    const db = yield* setup;
    const revised = prepareCatalog([{ ...free, group: "changed" }, next], "usd");
    const [, target] = yield* Effect.forEach(revised.entries, (entry) =>
      acceptVersion(db, app, entry, revised.currency),
    );
    const before = yield* db.all(app.synza_subscription);
    for (const current of [revised, prepareCatalog([], "usd")]) {
      yield* executeSubscribe(freeSelectionContext(db, app, current), {
        ...selection,
        planId: free.id,
      });
      assert.deepStrictEqual(yield* db.all(app.synza_subscription), before);
      assert.deepStrictEqual((yield* check({ db, tables: app, plans: [] }, usage)).balance, {
        remaining: 9n,
      });
    }
    yield* executeSubscribe(freeSelectionContext(db, app, revised), selection);
    const after = yield* db.all(app.synza_subscription);
    assert.isNotNull(after.find((row) => row.id === before[0].id)?.endedAt ?? null);
    assert.deepStrictEqual(
      after.filter((row) => row.endedAt === null).map((row) => row.planVersionId),
      [target.planVersionId],
    );
    assert.deepStrictEqual((yield* check({ db, tables: app, plans: [] }, usage)).balance, {
      remaining: 10n,
    });
  }),
);

// @lat: [[subscription#New subscriptions#Plan selection]]
it.effect("keeps independent ungrouped Plans without duplicating a reselection", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const catalog = prepareCatalog([plan({ id: "one" }), plan({ id: "two" })], "usd");
    for (const entry of catalog.entries) {
      yield* acceptVersion(db, app, entry, catalog.currency);
    }
    yield* saveCustomer(db, app, { id: "org" });
    for (const planId of ["one", "two", "one"]) {
      const result = yield* executeSubscribe(freeSelectionContext(db, app, catalog), {
        ...selection,
        planId,
      });
      assert.deepStrictEqual(result, { status: "accepted", paymentUrl: null });
    }
    const rows = yield* db.all(app.synza_subscription.include({ planVersion: true }));
    assert.sameMembers(
      rows.map((row) => row.planVersion?.planId),
      ["one", "two"],
    );
    assert.isTrue(rows.every((row) => row.endedAt === null && row.phase === "accepted"));
  }),
);

// @lat: [[subscription#Change a Plan#Replacement allowances]]
it.effect("anchors each daily reset at replacement, including a return to the first Plan", () =>
  Effect.gen(function* () {
    const db = yield* setup;
    yield* report({ db, tables: app, plans: [] }, { ...usage, amount: 9 });
    assert.deepStrictEqual((yield* check({ db, tables: app, plans: [] }, usage)).balance, {
      remaining: 0n,
    });
    const hour = 3_600_000;
    for (const [planId, elapsed] of [
      [next.id, 3],
      [free.id, 6],
    ] as const) {
      yield* TestClock.adjust("3 hours");
      const activeCatalog = planId === next.id ? catalog : initial;
      yield* executeSubscribe(freeSelectionContext(db, app, activeCatalog), {
        ...selection,
        planId,
      });
      const rows = yield* db.all(
        app.synza_subscription
          .where({ endedAt: null })
          .include({ allocations: true, planVersion: true }),
      );
      assert.lengthOf(rows, 1);
      const [current] = rows;
      assert.strictEqual(current.planVersion?.planId, planId);
      assert.deepStrictEqual((yield* check({ db, tables: app, plans: [] }, usage)).balance, {
        remaining: 10n,
      });
      assert.deepStrictEqual(current.activatedAt, new Date(elapsed * hour));
      assert.deepStrictEqual(
        current.allocations.map((row) => row.nextResetAt),
        [new Date((elapsed + 24) * hour)],
      );
    }
  }),
);

// @lat: [[authorization#Host boundary]]
it.effect.each(["paid", "pending", "scheduled"])("refuses to displace a %s commitment", (kind) =>
  Effect.gen(function* () {
    const db = yield* database;
    const paid = plan({ id: "paid", group: "base", prices: [{ amount: 3, interval: "month" }] });
    const plans = prepareCatalog([paid, next], "usd");
    const [version] = yield* Effect.forEach(plans.entries, (entry) =>
      acceptVersion(db, app, entry, plans.currency),
    );
    const { id: customerId } = yield* saveCustomer(db, app, { id: "org" });
    if (kind === "paid") yield* seedAllocation(db, app, customerId, paid.id);
    else
      yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_subscription, {
          customerId,
          planVersionId: version.planVersionId,
          phase: kind === "pending" ? "pending" : "scheduled",
          boundaryAt: new Date(100),
        }),
      );
    const before = yield* db.all(app.synza_subscription);
    const error = yield* Effect.flip(executeSubscribe(context(db), selection));
    assert.include(error, { code: "CONFLICT" });
    assert.deepStrictEqual(yield* db.all(app.synza_subscription), before);
    assert.isEmpty(yield* db.all(app.synza_entitlement));
  }),
);

// @lat: [[subscription#Change a Plan#Replacement allowances]]
it.effect.each(["synza_entitlement", "synza_activity_log"])(
  "rolls back replacement if writing %s fails",
  (table) =>
    Effect.gen(function* () {
      const db = yield* setup;
      const failure = new JazzError({ operation: "insert", cause: "rejected" });
      const failing: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              insert: (target, data, options) =>
                target._table === table ? Effect.fail(failure) : tx.insert(target, data, options),
            }),
          ),
      };
      const read = Effect.all([
        db.all(app.synza_subscription),
        db.all(app.synza_entitlement),
        db.all(app.synza_activity_log.orderBy("id")),
      ]);
      const before = yield* read;
      assert.strictEqual(
        yield* Effect.flip(executeSubscribe(context(failing), selection)),
        failure,
      );
      assert.deepStrictEqual(yield* read, before);
    }),
);

// @lat: [[storage#Jazz transaction acceptance]]
it.effect("does not repeat a replacement after a lost verdict", () =>
  Effect.gen(function* () {
    const db = yield* setup;
    const failure = new JazzError({ operation: "serializableTransaction", cause: "lost" });
    let attempts = 0;
    const lost: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db
          .serializableTransaction(body)
          .pipe(Effect.tap(() => (++attempts === 1 ? Effect.fail(failure) : Effect.void))),
    };
    const error = yield* Effect.flip(executeSubscribe(context(lost), selection));
    assert.include(error, { _tag: "AcceptanceUnknown" });
    assert.strictEqual(attempts, 1);
    assert.deepStrictEqual((yield* check({ db, tables: app, plans: [] }, usage)).balance, {
      remaining: 10n,
    });
  }),
);
