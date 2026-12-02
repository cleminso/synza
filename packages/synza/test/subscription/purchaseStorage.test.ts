import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import { plan } from "#catalog/catalog.model.ts";
import { acceptReadyVersions, retainCatalogVersions } from "#catalog/catalog.service.ts";
import { deleteCustomer } from "#customer/deleteCustomer.command.ts";
import { upsertCustomer } from "#customer/upsertCustomer.command.ts";
import {
  purchaseStore,
  readPurchase,
  recordPurchaseOutcome,
} from "#subscription/purchase.storage.ts";
import { selectSubscription } from "#subscription/subscribe.service.ts";

import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

const provider = {
  occupiedPlanVersions: () => Effect.succeed([]),
  synchronize: () => Effect.void,
  cleanUp: () => Effect.void,
  deleteOwnedRecords: () => Effect.void,
};
// This app contains only core tables. A provider double cannot store purchase identity.
const integration = {
  readSource: () => Effect.succeed({ hasBinding: false, futureIntent: "none" as const }),
  hasUnresolvedRequests: () => Effect.succeed(false),
  assertExecutable: () => Effect.die("Free selection must not require provider execution."),
  continuePurchase: () => Effect.die("Free selection must not continue provider work."),
};
const seed = Effect.fnUntraced(function* () {
  const backend = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (value) => Effect.promise(() => value.close()),
  );
  yield* Effect.promise(() => backend.ready());
  const db = Jazz.fromDb(backend.db);
  const versions = yield* retainCatalogVersions(db, app, {
    plans: [
      plan({ id: "free", group: "main", isDefault: true, includes: [] }),
      plan({ id: "selected", group: "main", includes: [] }),
    ],
  });
  yield* acceptReadyVersions(db, app, versions, () => Effect.die("Free terms."));
  yield* upsertCustomer(db, app, { id: "customer" }, provider);
  const customer = (yield* db.all(app.synza_customers))[0]!;
  return {
    db,
    customer,
    versions,
    select: (requestKey: string) =>
      selectSubscription(
        {
          db,
          tables: app,
          integration,
          approvedReturnOrigins: ["https://app.example"],
        },
        {
          customerId: "customer",
          planId: "selected",
          requestKey,
          successUrl: "https://app.example/success",
          cancelUrl: "https://app.example/cancel",
        },
      ),
  };
});

describe("core purchase persistence with native Jazz", () => {
  // @lat: [[customers#Free defaults]]
  it.effect("keeps unresolved core purchase occupancy when the provider reports no work", () =>
    Effect.gen(function* () {
      const { db, customer, versions } = yield* seed();
      const source = (yield* db.all(app.synza_subscriptions))[0]!;
      const target = versions.find((version) => version.planId === "selected")!;
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_subscriptions, source.id, {
            phase: "ended",
            endedAt: source.effectiveAt,
            endSequence: 2n,
          });
          yield* tx.update(app.synza_customers, customer.id, { billingSequence: 2n });
          yield* tx.insert(app.synza_purchases, {
            customerId: customer.id,
            requestKey: "occupied",
            planVersionId: target.id,
            sourceAssignmentId: source.id,
            outcome: "unresolved",
            admittedAt: new Date(),
          });
        }),
      );
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      const assignments = yield* db.all(app.synza_subscriptions);
      assert.deepStrictEqual(
        assignments.map((row) => row.id),
        [source.id],
      );
      assert.strictEqual(assignments[0]!.phase, "ended");
    }),
  );

  // @lat: [[storage#Purchase admission]]
  it.effect(
    "accepts one free purchase under concurrent identical identity without Stripe storage",
    () =>
      Effect.gen(function* () {
        const { db, customer, select } = yield* seed();
        const results = yield* Effect.all([select("shared"), select("shared")], { concurrency: 2 });
        assert.deepStrictEqual(
          results.map((value) => value.result.status),
          ["accepted", "accepted"],
        );
        assert.strictEqual(results.filter((value) => value.changed).length, 1);
        const rows = yield* db.all(app.synza_purchases);
        assert.lengthOf(rows, 1);
        assert.strictEqual(rows[0]!.customerId, customer.id);
        assert.strictEqual(rows[0]!.outcome, "accepted");
        const assignments = yield* db.all(app.synza_subscriptions);
        assert.lengthOf(assignments, 2);
        assert.lengthOf(
          assignments.filter((row) => row.phase === "assigned"),
          1,
        );
        const before = { rows, assignments, customers: yield* db.all(app.synza_customers) };
        yield* TestClock.adjust("1 day");
        assert.isFalse((yield* select("shared")).changed);
        assert.deepStrictEqual(yield* db.all(app.synza_purchases), before.rows);
        assert.deepStrictEqual(yield* db.all(app.synza_subscriptions), before.assignments);
        assert.deepStrictEqual(yield* db.all(app.synza_customers), before.customers);
      }),
  );

  // @lat: [[purchases#Identity and captured intent]]
  it.effect("continues the captured free version and preserves admission chronology", () =>
    Effect.gen(function* () {
      const { db, customer, versions, select } = yield* seed();
      const source = (yield* db.all(app.synza_subscriptions))[0]!;
      const target = versions.find((version) => version.planId === "selected")!;
      const admittedAt = new Date(0);
      const operation = yield* db.insert(app.synza_purchases, {
        customerId: customer.id,
        requestKey: "captured",
        planVersionId: target.id,
        sourceAssignmentId: source.id,
        outcome: "unresolved",
        admittedAt,
      });
      const changed = yield* retainCatalogVersions(db, app, {
        plans: [plan({ id: "selected", group: "another-group", includes: [] })],
      });
      yield* acceptReadyVersions(db, app, changed, () => Effect.die("Free terms."));
      yield* TestClock.adjust("1 day");
      assert.isTrue((yield* select("captured")).changed);
      const retained = (yield* db.all(app.synza_purchases))[0]!;
      assert.strictEqual(retained.id, operation.id);
      assert.strictEqual(retained.planVersionId, target.id);
      assert.deepStrictEqual(retained.admittedAt, admittedAt);
      assert.strictEqual(retained.outcome, "accepted");
      const accepted = (yield* db.all(app.synza_subscriptions)).find(
        (row) => row.id === retained.resultAssignmentId,
      )!;
      assert.strictEqual(accepted.planVersionId, target.id);
      assert.strictEqual(accepted.sourceAssignmentId, source.id);
    }),
  );

  // @lat: [[purchases#Identity and captured intent]]
  it.effect(
    "derives unresolved exact-version resume and accepted aliases without storing flags",
    () =>
      Effect.gen(function* () {
        const { db, customer } = yield* seed();
        const source = (yield* db.all(app.synza_subscriptions))[0]!;
        const admittedAt = new Date(0);
        const row = yield* db.insert(app.synza_purchases, {
          customerId: customer.id,
          requestKey: "resume",
          planVersionId: source.planVersionId,
          sourceAssignmentId: source.id,
          outcome: "unresolved",
          admittedAt,
        });
        const retained = yield* db.serializableTransaction((tx) => readPurchase(tx, app, row));
        const requestKey: string = retained.requestKey;
        assert.strictEqual(requestKey, "resume");
        assert.strictEqual(retained.requestedTransition, "resume");
        assert.strictEqual(retained.requestedPlanId, "free");
        yield* db.serializableTransaction((tx) =>
          recordPurchaseOutcome(tx, app, row.id, {
            outcome: "accepted",
            resultAssignmentId: source.id,
          }),
        );
        const replay = yield* db.serializableTransaction((tx) =>
          purchaseStore(app, integration).find(tx, customer.id, "resume"),
        );
        assert.strictEqual(replay[0]!.requestedTransition, "resume");
        assert.deepStrictEqual(replay[0]!.admittedAt, admittedAt);
      }),
  );

  // @lat: [[customers#Removal]]
  it.effect("deletes core purchase replay with the Customer", () =>
    Effect.gen(function* () {
      const { db, select } = yield* seed();
      yield* select("removed");
      yield* deleteCustomer(db, app, { id: "customer" }, provider);
      assert.lengthOf(yield* db.all(app.synza_purchases), 0);
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      assert.isTrue((yield* select("removed")).changed);
    }),
  );
});
