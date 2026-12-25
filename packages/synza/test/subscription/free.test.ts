import { assert, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { TestClock } from "effect/testing";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";
import type { Plan } from "synza/catalog";

import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";
import { check, report } from "#entitlement/usage.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import { subscribe } from "#subscription/operations.ts";

import { free, freeSelectionContext } from "../customer/free.ts";
import { saveCustomer } from "../customer/save.ts";
import { authorityClients } from "../jazz/authority.ts";
import { beforeFirstCommit } from "../jazz/beforeFirstCommit.ts";
import { app, database } from "../jazz/memory.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const target = plan({
  id: "basic",
  group: "base",
  includes: [credits({ limit: 20, reset: "week" })],
});
const selection = { customerId: "org", planId: target.id };
const usage = { customerId: "org", featureId: "credits" };
const publish = Effect.fnUntraced(function* (db: JazzDb, ...plans: Plan[]) {
  const catalog = prepareCatalog(plans, "usd");
  for (const entry of catalog.entries) yield* acceptVersion(db, app, entry, "usd");
  return freeSelectionContext(db, app, catalog);
});

// @lat: [[subscription#Select the current Plan]]
it.effect("keeps the assigned version, usage and anchor when the logical Plan moves Groups", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const ctx = yield* publish(db, target);
    assert.strictEqual((yield* Effect.flip(subscribe(ctx, selection)))._tag, "MissingCustomer");
    yield* saveCustomer(db, app, { id: "org" });
    yield* subscribe(ctx, selection);
    yield* report(ctx, { ...usage, amount: 7 });
    const grants = yield* db.all(app.synza_entitlement);
    assert.deepInclude(grants[0], { balance: 13n, nextResetAt: new Date(604800000) });
    const assigned = yield* db.all(app.synza_subscription);
    const changed = yield* publish(db, plan({ id: target.id, group: "other" }));
    yield* TestClock.adjust("1 day");
    yield* subscribe(changed, selection);
    yield* subscribe(yield* publish(db), selection);
    assert.deepStrictEqual(yield* db.all(app.synza_subscription), assigned);
    assert.deepStrictEqual(yield* db.all(app.synza_entitlement), grants);
    assert.lengthOf(yield* db.all(app.synza_activity_log), 2);
  }),
);

// @lat: [[subscription#Change a Plan#Replacement allowances]]
it.effect("replaces only the occupied Group with Fresh published allowances", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const initial = yield* publish(
      db,
      free,
      plan({ id: "side", group: "other" }),
      plan({ id: "a" }),
      plan({ id: "b" }),
    );
    yield* saveCustomer(db, app, { id: "org" }, initial.catalog);
    const source = Option.getOrThrow(yield* db.one(app.synza_subscription));
    for (const planId of ["side", "a", "b", "a"])
      yield* subscribe(initial, { ...selection, planId });
    const unrelated = (yield* db.all(app.synza_subscription)).filter((row) => row.id !== source.id);
    assert.lengthOf(unrelated, 3);
    yield* report(initial, { ...usage, amount: 6 });
    const old = Option.getOrThrow(yield* db.one(app.synza_entitlement));
    assert.strictEqual(old.balance, 4n);
    yield* publish(db, plan({ id: target.id, group: "base" }));
    const unpublished = freeSelectionContext(db, app, prepareCatalog([target], "usd"));
    assert.strictEqual(
      (yield* Effect.flip(subscribe(unpublished, selection)))._tag,
      "OfferUnavailable",
    );
    const ctx = yield* publish(db, target);
    yield* TestClock.adjust("1 hour");
    yield* subscribe(ctx, selection);
    const rows = yield* db.all(app.synza_subscription);
    assert.lengthOf(rows, 5);
    for (const row of unrelated) assert.deepInclude(rows, row);
    const now = new Date(3600000);
    assert.deepInclude(
      rows.find((row) => row.id === source.id),
      { endedAt: now },
    );
    const version = Option.getOrThrow(
      yield* db.one(app.synza_plan_version.where({ planId: target.id, version: 2n })),
    );
    const next = Option.getOrThrow(
      yield* db.one(app.synza_subscription.where({ planVersionId: version.id })),
    );
    assert.deepInclude(next, { activatedAt: now, eligibility: "eligible", phase: "accepted" });
    const grants = yield* db.all(app.synza_entitlement);
    assert.lengthOf(grants, 2);
    assert.deepInclude(grants, old);
    assert.deepInclude(
      grants.find((row) => row.subscriptionId === next.id),
      { balance: 20n, nextResetAt: new Date(608400000) },
    );
    assert.deepStrictEqual(yield* check(ctx, { ...usage, required: 21 }), {
      allowed: false,
      balance: { remaining: 20n },
    });
    const activity = yield* db.all(app.synza_activity_log);
    assert.lengthOf(activity, 6);
    assert.deepInclude(
      activity.find((row) => row.kind === "subscription.replaced"),
      {
        subscriptionId: next.id,
        planVersionId: version.id,
        details: { sourceAssignmentId: source.id, sourcePlanVersionId: source.planVersionId },
      },
    );
    yield* subscribe(initial, { ...selection, planId: free.id });
    const current = yield* db.all(
      app.synza_subscription.where({ endedAt: null, planVersionId: source.planVersionId }),
    );
    assert.lengthOf(current, 1);
    assert.notStrictEqual(current[0].id, source.id);
  }),
);

// @lat: [[entitlement#Grant allocations]]
it.effect("rolls back replacement when a duplicate inclusion prevents the last grant", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const initial = yield* publish(db, free);
    yield* saveCustomer(db, app, { id: "org" }, initial.catalog);
    const before = yield* db.all(app.synza_subscription);
    const grants = yield* db.all(app.synza_entitlement);
    const ctx = yield* publish(db, target);
    const { id: _id, ...copy } = Option.getOrThrow(
      yield* db.one(app.synza_plan_feature.where({ limit: 20n })),
    );
    yield* db.serializableTransaction((tx) => tx.insert(app.synza_plan_feature, copy));
    assert.strictEqual((yield* Effect.flip(subscribe(ctx, selection)))._tag, "InvalidGrant");
    assert.deepStrictEqual(yield* db.all(app.synza_subscription), before);
    assert.deepStrictEqual(yield* db.all(app.synza_entitlement), grants);
    assert.lengthOf(yield* db.all(app.synza_activity_log), 2);
  }),
);

// @lat: [[subscription#Subscription command decisions]]
it.effect("never replaces unfinished paid work with Free", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const paid = plan({ id: "paid", group: "base", prices: [{ amount: 10, interval: "month" }] });
    const ctx = yield* publish(db, target, paid);
    const customer = yield* saveCustomer(db, app, { id: "org" });
    const version = Option.getOrThrow(
      yield* db.one(app.synza_plan_version.where({ planId: paid.id })),
    );
    for (const phase of ["pending", "scheduled"] as const) {
      const row = yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_subscription, {
          synzaCustomerId: customer.id,
          planVersionId: version.id,
          phase,
          billingInterval: "month",
          billingIntervalCount: 1,
          ...(phase === "scheduled" ? { boundaryAt: new Date(1000) } : {}),
        }),
      );
      assert.strictEqual(
        (yield* Effect.flip(subscribe(ctx, selection)))._tag,
        "SubscriptionConflict",
      );
      assert.deepStrictEqual(yield* db.all(app.synza_subscription), [row]);
      yield* db.serializableTransaction((tx) => tx.delete(app.synza_subscription, row.id));
    }
    assert.isEmpty(yield* db.all(app.synza_entitlement));
    assert.lengthOf(yield* db.all(app.synza_activity_log), 1);
  }),
);

// @lat: [[authorization#Host boundary]]
it.effect("refuses replacement when another selection recreates the same source Plan", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const initial = yield* publish(left, free);
    yield* saveCustomer(left, app, { id: "org" }, initial.catalog);
    const { catalog } = yield* publish(left, target);
    const competitor = yield* publish(right, plan({ id: "other", group: "base" }));
    const original = freeSelectionContext(right, app, initial.catalog);
    const compete = Effect.gen(function* () {
      yield* subscribe(competitor, { ...selection, planId: "other" });
      yield* subscribe(original, { ...selection, planId: free.id });
      yield* report(original, { ...usage, amount: 3 });
    });
    const ctx = freeSelectionContext(beforeFirstCommit(left, compete), app, catalog);
    assert.strictEqual(
      (yield* Effect.flip(subscribe(ctx, selection)))._tag,
      "SubscriptionConflict",
    );
    const rows = yield* left.all(app.synza_subscription.include({ planVersion: true }));
    assert.lengthOf(rows, 3);
    const current = rows.filter((row) => row.endedAt === null);
    assert.lengthOf(current, 1);
    assert.strictEqual(current[0].planVersion?.planId, free.id);
    const grants = yield* left.all(app.synza_entitlement);
    assert.lengthOf(grants, 2);
    assert.deepInclude(
      grants.find((row) => row.subscriptionId === current[0].id),
      { balance: 7n },
    );
    const activity = yield* left.all(app.synza_activity_log);
    assert.lengthOf(activity, 4);
    assert.deepInclude(
      activity.find((row) => row.subscriptionId === current[0].id),
      {
        kind: "subscription.replaced",
      },
    );
  }),
);

// @lat: [[authorization#Host boundary]]
for (const winner of [free, target]) {
  it.effect(
    `a competing ${winner.id} Start cannot turn Start into replacement or duplicate grants`,
    () =>
      Effect.gen(function* () {
        const { left, right } = yield* authorityClients({ app, permissions });
        const ctx = yield* publish(left, target);
        const other = yield* publish(right, winner);
        yield* saveCustomer(left, app, { id: "org" });
        const compete = Effect.gen(function* () {
          yield* subscribe(other, { ...selection, planId: winner.id });
          yield* report(other, { ...usage, amount: 3 });
        });
        const attempt = subscribe(
          freeSelectionContext(beforeFirstCommit(left, compete), app, ctx.catalog),
          selection,
        );
        if (winner === target) assert.strictEqual((yield* attempt).status, "accepted");
        else assert.strictEqual((yield* Effect.flip(attempt))._tag, "SubscriptionConflict");
        assert.lengthOf(yield* left.all(app.synza_subscription), 1);
        const grants = yield* left.all(app.synza_entitlement);
        assert.lengthOf(grants, 1);
        assert.strictEqual(grants[0].balance, winner === target ? 17n : 7n);
        assert.lengthOf(yield* left.all(app.synza_activity_log), 2);
      }),
  );
}
