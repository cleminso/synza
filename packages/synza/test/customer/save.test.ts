import { assert, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Predicate, Redacted } from "effect";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { toSynzaError } from "#api/failure.ts";
import { retainCatalog } from "#catalog/retention.ts";
import { prepareCatalog } from "#catalog/versions.ts";

import { app, database } from "../jazz/memory.ts";
import { free } from "./free.ts";
import { saveCustomer } from "./save.ts";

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
    const created = yield* saveCustomer(db, app, profile);
    assert.deepInclude(created, {
      customerId: "org",
      name: "Acme",
      email: "a@example.org",
      metadata: { a: "1" },
    });
    const updated = yield* saveCustomer(db, app, {
      id: "org",
      name: undefined,
      metadata: Object.assign(Object.create(null), { b: "2" }),
    });
    assert.deepStrictEqual(updated, { ...created, metadata: { b: "2" } });
    const cleared = yield* saveCustomer(db, app, { id: "org", name: "", email: "", metadata: {} });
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
it.effect("rejects non-record metadata without changing the Customer", () =>
  Effect.gen(function* () {
    const db = yield* database;
    yield* saveCustomer(db, app, profile);
    const before = yield* billingState(db);
    for (const metadata of [new Map([["a", "b"]]), []]) {
      const input = { id: "org", name: "Changed", metadata };
      const error = yield* Effect.flip(saveCustomer(db, app, input));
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
      saveCustomer(db, app, { id: "org", metadata: { tier: ["private-value"] } }),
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
      const failure = yield* Effect.flip(saveCustomer(db, app, input));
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
    if (existing) yield* saveCustomer(db, app, profile);
    const gate = yield* pauseSave(db);
    const first = yield* Effect.forkChild(
      saveCustomer(gate.paused, app, { id: "org", name: "First" }),
    );
    yield* gate.staged;
    const winner = yield* saveCustomer(db, app, { id: "org", email: "winner@example.org" });
    yield* gate.resume;
    const accepted = yield* Fiber.join(first);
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
    const original = yield* saveCustomer(db, app, profile);
    const gate = yield* pauseSave(db);
    const first = yield* Effect.forkChild(
      Effect.flip(saveCustomer(gate.paused, app, { id: "org", name: "Stale" })),
    );
    yield* gate.staged;
    yield* db.serializableTransaction((tx) => tx.delete(app.synza_customer, original.id));
    if (replace) yield* saveCustomer(db, app, profile);
    const expected = yield* billingState(db);
    yield* gate.resume;
    const failure = yield* Fiber.join(first);
    const after = yield* billingState(db);
    assert.strictEqual(failure._tag, "CustomerConflict");
    assert.deepStrictEqual(after, expected);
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
it.effect.each(["customer.created", "subscription.activated"])(
  "rolls back Customer creation on %s failure",
  (kind) =>
    Effect.gen(function* () {
      const db = yield* database;
      const catalog = prepareCatalog([free], "usd");
      yield* retainCatalog(db, app, catalog);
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
                Predicate.hasProperty(data, "kind") &&
                data.kind === kind
                  ? Effect.fail(failure)
                  : tx.insert(table, data, options),
            }),
          ),
      };
      const error = yield* Effect.flip(saveCustomer(failing, app, profile, catalog));
      const after = yield* billingState(db);
      assert.strictEqual(error, failure);
      assert.deepStrictEqual(after, before);
    }),
);

// @lat: [[customerLifecycle#Save acceptance]]
it.effect("reports a lost Save response without reading back the committed profile", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const verdict = new JazzError({
      operation: "serializableTransaction",
      cause: "private verdict",
    });
    let transactions = 0;
    const lost: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db
          .serializableTransaction(body)
          .pipe(Effect.tap(() => (++transactions === 1 ? Effect.fail(verdict) : Effect.void))),
    };
    const failure = yield* Effect.flip(saveCustomer(lost, app, profile));
    if (failure._tag !== "UncertainSave") return assert.fail(failure._tag);
    assert.strictEqual(failure.customerId, profile.id);
    assert.strictEqual(toSynzaError(failure, () => undefined).code, "OUTCOME_UNKNOWN");
    assert.strictEqual(Redacted.value(failure.cause.cause), verdict);
    assert.notInclude(JSON.stringify(failure), "private");
    assert.strictEqual(transactions, 1);
    const { customers, activity } = yield* billingState(db);
    assert.lengthOf(customers, 1);
    assert.strictEqual(customers[0].customerId, profile.id);
    assert.lengthOf(activity, 1);
  }),
);
