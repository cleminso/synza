import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { plan } from "synza/catalog";

import { retainCatalog } from "#catalog/retention.ts";
import { saveCustomer, upsertCustomer } from "#customer/save.ts";

import { app, database } from "../jazz/memory.ts";
import { free } from "./free.ts";

const extra = { ...free, id: "extra", group: "extra" };
const profile = { id: "org", name: "Acme", email: "a@example.org", metadata: { a: "1" } };

// Let a real competing transaction commit after Save has staged all its writes.
const pauseSave = Effect.fnUntraced(function* (db: JazzDb) {
  const staged = yield* Deferred.make<void>();
  const resume = yield* Deferred.make<void>();
  const paused: JazzDb = {
    ...db,
    serializableTransaction: (body) =>
      db.serializableTransaction((tx) =>
        body(tx).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(staged, undefined);
              yield* Deferred.await(resume);
            }),
          ),
        ),
      ),
  };
  return { paused, staged: Deferred.await(staged), resume: Deferred.succeed(resume, undefined) };
});

// @lat: [[customer#Create or update a Customer]]
it.effect("preserves omitted fields, replaces metadata and clears supplied fields", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const { customer: created } = yield* saveCustomer(db, app, [], "usd", profile);
    assert.deepInclude(created, {
      customerId: "org",
      name: "Acme",
      email: "a@example.org",
      metadata: { a: "1" },
    });
    const { customer: updated } = yield* saveCustomer(db, app, [], "usd", {
      id: "org",
      name: undefined,
      metadata: Object.assign(Object.create(null), { b: "2" }),
    });
    assert.deepStrictEqual(updated, { ...created, metadata: { b: "2" } });
    const { customer: cleared } = yield* saveCustomer(db, app, [], "usd", {
      id: "org",
      name: "",
      email: "",
      metadata: {},
    });
    assert.deepStrictEqual(cleared, {
      id: created.id,
      customerId: "org",
      name: null,
      email: null,
      metadata: null,
    });
    const customers = yield* db.all(app.synza_customer);
    assert.deepStrictEqual(customers, [cleared]);
    const activity = yield* db.all(app.synza_activity_log);
    assert.lengthOf(activity, 1);
    assert.deepInclude(activity[0], { kind: "customer.created", customerId: created.id });
  }),
);

// @lat: [[customer#Create or update a Customer]]
it.effect("rejects non-record metadata without changing or synchronizing the Customer", () =>
  Effect.gen(function* () {
    const db = yield* database;
    yield* saveCustomer(db, app, [], "usd", profile);
    const before = yield* billingState(db);
    for (const metadata of [new Map([["a", "b"]]), []]) {
      const input = { id: "org", name: "Changed", metadata, upsertProviderCustomer: true };
      const error = yield* Effect.flip(
        upsertCustomer(db, app, [], "usd", input, () => Effect.die("Unexpected Customer sync")),
      );
      assert.strictEqual(error._tag, "InvalidCustomerInput");
      assert.include(error.message, "org");
      assert.include(error.message, "metadata");
      assert.include(error.message, "record");
    }
    assert.deepStrictEqual(yield* billingState(db), before);
  }),
);

// @lat: [[customer#Create or update a Customer]]
it.effect("identifies the invalid metadata entry without disclosing its value", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const error = yield* Effect.flip(
      saveCustomer(db, app, [], "usd", { id: "org", metadata: { tier: ["private-value"] } }),
    );
    assert.strictEqual(error._tag, "InvalidCustomerInput");
    for (const detail of ["org", "metadata", "tier", "string"])
      assert.include(error.message, detail);
    assert.notInclude(JSON.stringify(error), "private-value");
  }),
);

// @lat: [[customer#Create or update a Customer]]
it.effect("rejects empty IDs and null profile fields before writes", () =>
  Effect.gen(function* () {
    const db = yield* database;
    for (const input of [
      { id: "" },
      { ...profile, name: null },
      { ...profile, email: null },
      { ...profile, metadata: null },
    ]) {
      const failure = yield* Effect.flip(saveCustomer(db, app, [], "usd", input));
      assert.strictEqual(failure._tag, "InvalidCustomerInput");
    }
    const { customers, activity } = yield* billingState(db);
    assert.isEmpty(customers);
    assert.isEmpty(activity);
  }),
);

// @lat: [[customerLifecycle#Save acceptance]]
it.effect.each([false, true])("rechecks a competing profile write (existing=%s)", (existing) =>
  Effect.gen(function* () {
    const db = yield* database;
    if (existing) yield* saveCustomer(db, app, [], "usd", profile);
    const gate = yield* pauseSave(db);
    const first = yield* Effect.forkChild(
      saveCustomer(gate.paused, app, [], "usd", { id: "org", name: "First" }),
    );
    yield* gate.staged;
    const { customer: winner } = yield* saveCustomer(db, app, [], "usd", {
      id: "org",
      email: "winner@example.org",
    });
    yield* gate.resume;
    const { customer: accepted } = yield* Fiber.join(first);
    assert.deepInclude(accepted, { id: winner.id, name: "First", email: "winner@example.org" });
    const { customers, activity } = yield* billingState(db);
    assert.deepStrictEqual(customers, [accepted]);
    assert.lengthOf(activity, 1);
  }),
);

// @lat: [[customerLifecycle#Save acceptance]]
it.effect.each([false, true])("refuses a retry after removal (replacement=%s)", (replace) =>
  Effect.gen(function* () {
    const db = yield* database;
    const { customer: original } = yield* saveCustomer(db, app, [], "usd", profile);
    const gate = yield* pauseSave(db);
    const first = yield* Effect.forkChild(
      Effect.flip(saveCustomer(gate.paused, app, [], "usd", { id: "org", name: "Stale" })),
    );
    yield* gate.staged;
    yield* db.serializableTransaction((tx) => tx.delete(app.synza_customer, original.id));
    if (replace) yield* saveCustomer(db, app, [], "usd", profile);
    const expected = yield* billingState(db);
    yield* gate.resume;
    const failure = yield* Fiber.join(first);
    const after = yield* billingState(db);
    assert.strictEqual(failure._tag, "CustomerConflict");
    assert.deepStrictEqual(after, expected);
  }),
);

// @lat: [[customer#Free defaults]]
it.effect("fills only vacant Groups using retained Plan and Group terms", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const moved = { ...free, group: "moved" };
    const replacement = { ...free, id: "replacement" };
    const missing = { ...free, id: "missing", group: "missing" };
    const blocked = { ...free, id: "blocked", group: "blocked" };
    const scheduled = { ...free, id: "scheduled", group: "scheduled" };
    const paid = plan({ id: "paid", group: "blocked", prices: [{ amount: 5, interval: "month" }] });
    const [original, retainedPaid, fallback, sourceVersion] = yield* retainCatalog(
      db,
      app,
      [
        free,
        paid,
        { ...scheduled, group: "old", default: false },
        { ...paid, id: "old", group: "old" },
      ],
      "usd",
    );
    const { customer } = yield* saveCustomer(db, app, [free], "usd", profile);
    const [grant] = yield* db.all(app.synza_entitlement);
    const declarations = [moved, replacement, blocked, scheduled, extra];
    const versions = yield* retainCatalog(db, app, declarations, "usd");
    const [, , , , available] = versions.map(Result.getOrThrow);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        yield* tx.update(app.synza_entitlement, grant.id, { balance: 3n });
        yield* tx.insert(app.synza_subscription, {
          customerId: customer.id,
          planVersionId: Result.getOrThrow(retainedPaid).planVersionId,
          phase: "accepted",
          billingInterval: "month",
          billingIntervalCount: 1,
          eligibility: "ineligible",
          activatedAt: new Date(0),
        });
        const source = yield* tx.insert(app.synza_subscription, {
          customerId: customer.id,
          planVersionId: Result.getOrThrow(sourceVersion).planVersionId,
          phase: "accepted",
          billingInterval: "month",
          billingIntervalCount: 1,
          eligibility: "eligible",
          activatedAt: new Date(0),
          accessEndsAt: new Date(3600000),
        });
        yield* tx.insert(app.synza_subscription, {
          customerId: customer.id,
          planVersionId: Result.getOrThrow(fallback).planVersionId,
          sourceAssignmentId: source.id,
          timing: "periodEnd",
          boundaryAt: source.accessEndsAt,
          phase: "scheduled",
        });
        yield* tx.insert(app.synza_subscription, {
          customerId: customer.id,
          planVersionId: available.planVersionId,
          phase: "accepted",
          activatedAt: new Date(0),
          endedAt: new Date(1),
        });
      }),
    );
    const existing = yield* db.all(app.synza_subscription);
    assert.deepInclude(
      existing.find((row) => row.id === grant.subscriptionId),
      { planVersionId: Result.getOrThrow(original).planVersionId },
    );
    const save = saveCustomer(db, app, [...declarations, missing], "usd", { id: "org" });
    yield* TestClock.adjust("1 minute");
    const { defaults: addedDefaults } = yield* save;
    yield* TestClock.adjust("1 minute");
    const repeated = yield* save;
    assert.deepStrictEqual(repeated.defaults, []);
    const assignments = yield* db.all(app.synza_subscription);
    assert.lengthOf(assignments, existing.length + 1);
    for (const row of existing) assert.deepInclude(assignments, row);
    const added = assignments.filter((row) => !existing.some((old) => old.id === row.id));
    assert.deepStrictEqual(addedDefaults, added);
    assert.deepInclude(added[0], { planVersionId: available.planVersionId, phase: "accepted" });
    const grants = yield* db.all(app.synza_entitlement);
    assert.lengthOf(grants, 2);
    assert.deepInclude(grants, { ...grant, balance: 3n });
    assert.deepInclude(
      grants.find((row) => row.subscriptionId === added[0].id),
      { balance: 10n },
    );
  }),
);

// @lat: [[customerLifecycle#Save acceptance]]
it.effect.each(["pending", "activation"] as const)(
  "rechecks occupancy after competing %s",
  (rival) =>
    Effect.gen(function* () {
      const db = yield* database;
      const [ready] = yield* retainCatalog(db, app, [free], "usd");
      const { customer } = yield* saveCustomer(db, app, [], "usd", profile);
      const gate = yield* pauseSave(db);
      const first = yield* Effect.forkChild(
        saveCustomer(gate.paused, app, [free], "usd", { id: "org", name: "Saved" }),
      );
      yield* gate.staged;
      if (rival === "pending") {
        const [paid] = yield* retainCatalog(
          db,
          app,
          [plan({ id: "paid", group: "base", prices: [{ amount: 5, interval: "month" }] })],
          "usd",
        );
        yield* db.serializableTransaction((tx) =>
          tx.insert(app.synza_subscription, {
            customerId: customer.id,
            planVersionId: Result.getOrThrow(paid).planVersionId,
            phase: "pending",
            billingInterval: "month",
            billingIntervalCount: 1,
          }),
        );
      } else {
        yield* saveCustomer(db, app, [free], "usd", profile);
      }
      yield* gate.resume;
      const accepted = yield* Fiber.join(first);
      assert.deepStrictEqual(accepted.defaults, []);
      assert.strictEqual(accepted.customer.name, "Saved");
      const rows = yield* db.all(app.synza_subscription);
      assert.lengthOf(rows, 1);
      if (rival === "activation")
        assert.strictEqual(rows[0].planVersionId, Result.getOrThrow(ready).planVersionId);
      else assert.strictEqual(rows[0].phase, "pending");
      const count = rival === "activation" ? 1 : 0;
      const grants = yield* db.all(app.synza_entitlement);
      const activations = yield* db.all(
        app.synza_activity_log.where({ kind: "subscription.activated" }),
      );
      assert.lengthOf(grants, count);
      assert.lengthOf(activations, count);
    }),
);

// @lat: [[catalog#Choose default Plans]]
it.effect("refuses competing Free and paid defaults without accepting a profile", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const paid = plan({ id: "paid", group: "base", default: true, prices: [{ amount: 1 }] });
    const failure = yield* Effect.flip(saveCustomer(db, app, [free, paid], "usd", profile));
    assert.strictEqual(failure._tag, "InvalidCatalog");
    const { customers, activity } = yield* billingState(db);
    assert.isEmpty(customers);
    assert.isEmpty(activity);
  }),
);

function billingState(db: JazzDb) {
  return Effect.all({
    customers: db.all(app.synza_customer.orderBy("id")),
    assignments: db.all(app.synza_subscription.orderBy("id")),
    grants: db.all(app.synza_entitlement.orderBy("id")),
    activity: db.all(app.synza_activity_log.orderBy("id")),
  });
}

// @lat: [[customerLifecycle#Save acceptance]]
it.effect.each([false, true])(
  "rolls back the profile and both defaults on activity failure (existing=%s)",
  (existing) =>
    Effect.gen(function* () {
      const db = yield* database;
      const plans = [free, extra];
      const versions = yield* retainCatalog(db, app, plans, "usd");
      const [, second] = versions.map(Result.getOrThrow);
      if (existing) {
        const original = { ...free, id: "original", group: "original" };
        yield* retainCatalog(db, app, [original], "usd");
        yield* saveCustomer(db, app, [original], "usd", { id: "org", name: "Original" });
      }
      const before = yield* billingState(db);
      const failure = new JazzError({ operation: "insert", cause: "activity unavailable" });
      const failing: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              insert: (table, data, options) =>
                table._table === app.synza_activity_log._table &&
                typeof data === "object" &&
                data !== null &&
                "planVersionId" in data &&
                data.planVersionId === second.planVersionId
                  ? Effect.fail(failure)
                  : tx.insert(table, data, options),
            }),
          ),
      };
      const error = yield* Effect.flip(saveCustomer(failing, app, plans, "usd", profile));
      const after = yield* billingState(db);
      assert.strictEqual(error, failure);
      assert.deepStrictEqual(after, before);
    }),
);

function loseResponse(db: JazzDb, afterCommit: Effect.Effect<void, unknown>) {
  let beforeConfirmation: unknown;
  const lost: JazzDb = {
    ...db,
    serializableTransaction: (body) =>
      db.serializableTransaction(body).pipe(
        Effect.tap(() =>
          Effect.gen(function* () {
            if (beforeConfirmation !== undefined) return;
            yield* Effect.orDie(afterCommit);
            beforeConfirmation = yield* billingState(db);
            return yield* new JazzError({
              operation: "serializableTransaction",
              cause: "response lost",
            });
          }),
        ),
      ),
  };
  return {
    lost,
    assertPreserved: Effect.gen(function* () {
      const after = yield* billingState(db);
      assert.deepStrictEqual(after, beforeConfirmation);
      return after;
    }),
  };
}

// @lat: [[storage#Operation acceptance owners]]
it.effect("reports uncertainty when confirmation itself fails", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const lost: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db
          .serializableTransaction(body)
          .pipe(
            Effect.andThen(
              Effect.fail(
                new JazzError({ operation: "serializableTransaction", cause: "unreachable" }),
              ),
            ),
          ),
    };
    const failure = yield* Effect.flip(saveCustomer(lost, app, [], "usd", profile));
    assert.strictEqual(failure._tag, "UncertainSave");
    const customers = yield* db.all(app.synza_customer);
    assert.lengthOf(customers, 1);
  }),
);

// @lat: [[storage#Operation acceptance owners]]
it.effect("confirms the accepted profile and both defaults without restoring consumed units", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const plans = [free, extra];
    yield* retainCatalog(db, app, plans, "usd");
    const { lost, assertPreserved } = loseResponse(
      db,
      Effect.gen(function* () {
        const [grant] = yield* db.all(app.synza_entitlement);
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_entitlement, grant.id, { balance: 2n }),
        );
      }),
    );
    const accepted = yield* saveCustomer(lost, app, plans, "usd", profile);
    const { customers, assignments, grants } = yield* assertPreserved;
    assert.sameDeepMembers([...accepted.defaults], assignments);
    assert.deepStrictEqual(customers, [accepted.customer]);
    assert.lengthOf(assignments, 2);
    assert.sameMembers(
      grants.map((row) => row.balance),
      [2n, 10n],
    );
  }),
);

// @lat: [[storage#Operation acceptance owners]]
it.effect.each(["profile", "identity", "free", "extra"] as const)(
  "keeps uncertainty after a change to %s",
  (change) =>
    Effect.gen(function* () {
      const db = yield* database;
      const plans = change === "free" || change === "extra" ? [free, extra] : [];
      const retained = yield* retainCatalog(db, app, plans, "usd");
      const versions = retained.map(Result.getOrThrow);
      const { lost, assertPreserved } = loseResponse(
        db,
        db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            const [customer] = yield* tx.all(app.synza_customer);
            if (change === "identity") {
              const { id, ...fields } = customer;
              yield* tx.delete(app.synza_customer, id);
              yield* tx.insert(app.synza_customer, fields);
            } else if (change === "profile") {
              yield* tx.update(app.synza_customer, customer.id, { metadata: { changed: "yes" } });
            } else {
              const target = versions[change === "free" ? 0 : 1];
              const [assignment] = yield* tx.all(
                app.synza_subscription.where({ planVersionId: target.planVersionId }),
              );
              const { id, ...fields } = assignment;
              yield* tx.delete(app.synza_subscription, id);
              const replacement = yield* tx.insert(app.synza_subscription, fields);
              const [grant] = yield* tx.all(app.synza_entitlement.where({ subscriptionId: id }));
              yield* tx.update(app.synza_entitlement, grant.id, { subscriptionId: replacement.id });
            }
          }),
        ),
      );
      const failure = yield* Effect.flip(saveCustomer(lost, app, plans, "usd", profile));
      assert.strictEqual(failure._tag, "UncertainSave");
      yield* assertPreserved;
    }),
);
