import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, type JazzDb } from "jazz-tools/effect";
import { feature, plan } from "../../src/catalog/catalog.model.ts";
import { acceptReadyVersions, retainCatalogVersions } from "../../src/catalog/catalog.service.ts";
import { report } from "../../src/entitlement/entitlement.service.ts";
import { upsertCustomer } from "../../src/customer/upsertCustomer.command.ts";
import { CustomerError } from "../../src/customer/customer.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

// Local provider double: no provider execution or compatibility is established.
const provider = {
  occupiedPlanVersions: () => Effect.succeed<readonly string[]>([]),
  synchronize: () => Effect.void,
  cleanUp: () => Effect.void,
  deleteOwnedRecords: () => Effect.void,
};
const messages = feature({ id: "messages", kind: "metered", unit: "message" });
const openStore = Effect.fnUntraced(function* () {
  const backend = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (value) => Effect.promise(() => value.close()),
  );
  yield* Effect.promise(() => backend.ready());
  const db = Jazz.fromDb(backend.db);
  const versions = yield* retainCatalogVersions(db, app, {
    plans: [
      plan({
        id: "free",
        group: "main",
        isDefault: true,
        includes: [messages({ limit: 10, reset: "year" })],
      }),
    ],
  });
  yield* acceptReadyVersions(db, app, versions, () =>
    Effect.die(new Error("Free defaults do not need payment evidence.")),
  );
  return { db, version: versions[0]! };
});

describe("Customer setup with native Jazz", () => {
  // @lat: [[storage#Customer setup acceptance]]
  it.live("rejects incomplete occupancy without accepting setup or synchronizing", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      let synchronized = false;
      const result = yield* Effect.result(
        upsertCustomer(
          db,
          app,
          { id: "customer", upsertProviderCustomer: true },
          {
            ...provider,
            occupiedPlanVersions: () => Effect.succeed(["missing-version"]),
            synchronize: () =>
              Effect.sync(() => {
                synchronized = true;
              }),
          },
        ),
      );
      assert.strictEqual(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert(result.failure instanceof CustomerError);
        assert.strictEqual(result.failure.code, "INTERNAL_ERROR");
      }
      assert.strictEqual(synchronized, false);
      assert.lengthOf(yield* db.all(app.synza_customers), 0);
      assert.lengthOf(yield* db.all(app.synza_subscriptions), 0);
      assert.lengthOf(yield* db.all(app.synza_entitlements), 0);
    }),
  );

  // @lat: [[allowances#Safety requirements]]
  // @lat: [[customers#Setup and profile]]
  it.live("preserves consumed allocations and applies only supplied profile fields", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      yield* upsertCustomer(
        db,
        app,
        { id: "customer", email: "old@example.com", name: "Name", metadata: { old: "yes" } },
        provider,
      );
      assert.deepStrictEqual(
        yield* report(db, app, {
          customerId: "customer",
          featureId: "messages",
          attemptId: "use",
          amount: 3,
        }),
        { success: true, consumed: 3n },
      );
      const assignments = yield* db.all(app.synza_subscriptions);
      const entitlements = yield* db.all(app.synza_entitlements);
      assert.strictEqual(entitlements[0]!.baseConsumed, 3n);
      const customers = yield* db.all(app.synza_customers);
      assert.deepStrictEqual(
        yield* upsertCustomer(
          db,
          app,
          { id: "customer", email: "", name: undefined, metadata: {} },
          provider,
        ),
        { id: "customer", name: "Name", metadata: {} },
      );
      assert.deepStrictEqual(yield* db.all(app.synza_subscriptions), assignments);
      assert.deepStrictEqual(yield* db.all(app.synza_entitlements), entitlements);
      assert.strictEqual(
        (yield* db.all(app.synza_customers))[0]!.billingSequence,
        customers[0]!.billingSequence,
      );
    }),
  );

  // @lat: [[customers#Free defaults]]
  it.live("retains scheduled and provider occupancy without granting defaults", () =>
    Effect.gen(function* () {
      const { db, version } = yield* openStore();
      const occupiedProvider = {
        ...provider,
        occupiedPlanVersions: () => Effect.succeed([version.id]),
      };
      yield* upsertCustomer(db, app, { id: "customer" }, occupiedProvider);
      assert.lengthOf(yield* db.all(app.synza_subscriptions), 0);
      const customer = (yield* db.all(app.synza_customers))[0]!;
      const now = new Date();
      yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_subscriptions, {
          customerId: customer.id,
          planVersionId: version.id,
          phase: "scheduled",
          recordedAt: now,
          updatedAt: now,
        }),
      );
      const assignments = yield* db.all(app.synza_subscriptions);
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      assert.deepStrictEqual(yield* db.all(app.synza_subscriptions), assignments);
      assert.lengthOf(yield* db.all(app.synza_entitlements), 0);
    }),
  );

  // @lat: [[customers#Free defaults]]
  // @lat: [[subscriptions#Purchase occupancy]]
  it.live("uses retained Groups and logical Plans across a catalog Group change", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      const assignments = yield* db.all(app.synza_subscriptions);
      const entitlements = yield* db.all(app.synza_entitlements);
      const versions = yield* retainCatalogVersions(db, app, {
        plans: [
          plan({
            id: "free",
            group: "moved",
            isDefault: true,
            includes: [messages({ limit: 20, reset: "year" })],
          }),
          plan({
            id: "other",
            group: "main",
            isDefault: true,
            includes: [messages({ limit: 30, reset: "year" })],
          }),
        ],
      });
      yield* acceptReadyVersions(db, app, versions, () =>
        Effect.die(new Error("Free defaults do not need payment evidence.")),
      );
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      assert.deepStrictEqual(yield* db.all(app.synza_subscriptions), assignments);
      assert.deepStrictEqual(yield* db.all(app.synza_entitlements), entitlements);
    }),
  );

  // @lat: [[customers#Free defaults]]
  // @lat: [[allowances#Safety requirements]]
  it.live("creates new allocation identities after ended history", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      const assignment = (yield* db.all(app.synza_subscriptions))[0]!;
      const original = (yield* db.all(app.synza_entitlements))[0]!;
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_subscriptions, assignment.id, {
            phase: "ended",
            endedAt: new Date(),
            endSequence: 2n,
          });
          yield* tx.update(app.synza_customers, assignment.customerId, { billingSequence: 2n });
        }),
      );
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      const allocations = yield* db.all(app.synza_entitlements);
      assert.lengthOf(allocations, 2);
      assert.deepStrictEqual(
        allocations.find((row) => row.id === original.id),
        original,
      );
      const fresh = allocations.find((row) => row.id !== original.id)!;
      assert.notStrictEqual(fresh.periodId, original.periodId);
      assert.notStrictEqual(fresh.subscriptionId, original.subscriptionId);
      assert.strictEqual(fresh.baseConsumed, 0n);
    }),
  );

  // @lat: [[storage#Customer setup acceptance]]
  // @lat: [[setupCustomer#Failure boundaries]]
  it.live("synchronizes the accepted Customer and defaults outside setup acceptance", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      let synchronized = false;
      yield* upsertCustomer(
        db,
        app,
        { id: "customer", upsertProviderCustomer: true },
        {
          ...provider,
          synchronize: Effect.fnUntraced(function* (acceptedDb: JazzDb, rowId: string) {
            const customers = yield* acceptedDb.all(app.synza_customers.where({ id: rowId }));
            assert.strictEqual(customers[0]!.customerId, "customer");
            assert.lengthOf(yield* acceptedDb.all(app.synza_subscriptions), 1);
            assert.lengthOf(yield* acceptedDb.all(app.synza_entitlements), 1);
            synchronized = true;
          }, Effect.orDie),
        },
      );
      assert.strictEqual(synchronized, true);
    }),
  );
});
