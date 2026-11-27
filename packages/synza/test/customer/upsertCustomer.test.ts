import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, JazzError, JazzWriteRejected, type JazzDb } from "jazz-tools/effect";
import { feature, plan } from "../../src/catalog/catalog.model.ts";
import { acceptReadyVersions, retainCatalogVersions } from "../../src/catalog/catalog.service.ts";
import { report } from "../../src/entitlement/entitlement.service.ts";
import { upsertCustomer, upsertCustomerWithNotification } from "../../src/customer/upsertCustomer.command.ts";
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
  // @lat: [[appEvents#Trigger scope]]
  it.live("accepts overlapping setup once and preserves consumed defaults on reentry", () =>
    Effect.gen(function* () {
      const { db, version } = yield* openStore();
      const overlapping = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined).pipe(Effect.asVoid));
      let completedBodies = 0;
      const competing: JazzDb = {
        ...db,
        serializableTransaction: (body) => db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            const result = yield* body(tx);
            // Hold both initial decisions before native commit; retries read fresh facts.
            if (++completedBodies <= 2) {
              if (completedBodies === 2) yield* Deferred.succeed(overlapping, undefined);
              yield* Deferred.await(release);
            }
            return result;
          }),
        ),
      };
      const notifications: string[] = [];
      const setup = () => upsertCustomerWithNotification(
        competing, app, { id: "customer" }, provider,
        (customerId) => Effect.sync(() => { notifications.push(customerId); }),
      );
      const first = yield* setup().pipe(Effect.forkChild);
      const second = yield* setup().pipe(Effect.forkChild);
      yield* Deferred.await(overlapping);
      assert.deepStrictEqual(notifications, []);
      yield* Deferred.succeed(release, undefined);
      assert.deepStrictEqual(yield* Fiber.join(first), { id: "customer" });
      assert.deepStrictEqual(yield* Fiber.join(second), { id: "customer" });
      assert.deepStrictEqual(notifications, ["customer"]);
      const customers = yield* db.all(app.synza_customers);
      const assignments = yield* db.all(app.synza_subscriptions);
      const entitlements = yield* db.all(app.synza_entitlements);
      assert.lengthOf(customers, 1);
      assert.strictEqual(customers[0]!.customerId, "customer");
      assert.lengthOf(assignments, 1);
      assert.strictEqual(assignments[0]!.customerId, customers[0]!.id);
      assert.strictEqual(assignments[0]!.planVersionId, version.id);
      assert.strictEqual(assignments[0]!.phase, "assigned");
      assert.lengthOf(entitlements, 1);
      assert.strictEqual(entitlements[0]!.customerId, customers[0]!.id);
      assert.strictEqual(entitlements[0]!.subscriptionId, assignments[0]!.id);
      assert.strictEqual(entitlements[0]!.limit, 10n);
      assert.strictEqual(entitlements[0]!.baseConsumed, 0n);
      assert.deepStrictEqual(yield* report(db, app, {
        customerId: "customer", featureId: "messages", attemptId: "after-overlap", amount: 3,
      }), { success: true, consumed: 3n });
      const afterReportCustomers = yield* db.all(app.synza_customers);
      const consumed = yield* db.all(app.synza_entitlements);
      assert.strictEqual(consumed[0]!.baseConsumed, 3n);
      assert.deepStrictEqual(yield* setup(), { id: "customer" });
      assert.deepStrictEqual(notifications, ["customer"]);
      assert.deepStrictEqual(yield* db.all(app.synza_customers), afterReportCustomers);
      assert.deepStrictEqual(yield* db.all(app.synza_subscriptions), assignments);
      assert.deepStrictEqual(yield* db.all(app.synza_entitlements), consumed);
    }),
  );

  // @lat: [[storage#Customer setup acceptance]]
  it.live.each([
    "accepted", "missingAssignment", "replacementAssignment", "wrongCustomer", "wrongVersion",
    "identity", "profile", "email", "metadata",
    "sequence", "removal",
  ] as const)("reconciles uncertain setup using Customer and exact default evidence: %s", (evidence) =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      let synchronized = 0;
      const notified: string[] = [];
      let attempts = 0;
      // The real memory authority accepts once. This double loses only the verdict,
      // then changes selected evidence before the command's remote reconciliation.
      const uncertain: JazzDb = {
        ...db,
        serializableTransaction: (body) => db.serializableTransaction(body).pipe(
          Effect.flatMap(() => Effect.gen(function* () {
            attempts++;
            const customer = (yield* db.all(app.synza_customers))[0]!;
            const assignment = (yield* db.all(app.synza_subscriptions))[0]!;
            yield* db.serializableTransaction((tx) => Effect.gen(function* () {
              switch (evidence) {
                case "missingAssignment":
                  yield* tx.delete(app.synza_subscriptions, assignment.id);
                  break;
                case "replacementAssignment": {
                  const { id: attemptedId, ...fields } = assignment;
                  yield* tx.delete(app.synza_subscriptions, attemptedId);
                  const replacement = yield* tx.insert(app.synza_subscriptions, fields);
                  assert.notStrictEqual(replacement.id, attemptedId);
                  assert.strictEqual(replacement.customerId, customer.id);
                  assert.strictEqual(replacement.planVersionId, assignment.planVersionId);
                  break;
                }
                case "wrongCustomer":
                  yield* tx.update(app.synza_subscriptions, assignment.id, { customerId: crypto.randomUUID() });
                  break;
                case "wrongVersion":
                  yield* tx.update(app.synza_subscriptions, assignment.id, { planVersionId: crypto.randomUUID() });
                  break;
                case "profile":
                  yield* tx.update(app.synza_customers, customer.id, { name: "Other profile" });
                  break;
                case "identity":
                  yield* tx.update(app.synza_customers, customer.id, { customerId: "other-customer" });
                  break;
                case "email":
                  yield* tx.update(app.synza_customers, customer.id, { email: "other@example.com" });
                  break;
                case "metadata":
                  yield* tx.update(app.synza_customers, customer.id, { metadata: { accepted: "no" } });
                  break;
                case "sequence":
                  yield* tx.update(app.synza_customers, customer.id, { billingSequence: customer.billingSequence + 1n });
                  break;
                case "removal":
                  yield* tx.update(app.synza_customers, customer.id, { removalId: crypto.randomUUID() });
                  break;
              }
            }));
            return yield* new JazzError({
              operation: "serializableTransaction",
              cause: new Error("Injected lost setup acceptance verdict."),
            });
          })),
        ),
      };
      const result = yield* Effect.result(upsertCustomerWithNotification(
        uncertain, app, {
          id: "customer", name: "Accepted profile", email: "accepted@example.com",
          metadata: { accepted: "yes" }, upsertProviderCustomer: true,
        },
        { ...provider, synchronize: () => Effect.sync(() => { synchronized++; }) },
        (customerId) => Effect.sync(() => { notified.push(customerId); }),
      ));
      assert.strictEqual(attempts, 1);
      if (evidence === "accepted") {
        assert.strictEqual(result._tag, "Success");
        assert.strictEqual(synchronized, 1);
        assert.deepStrictEqual(notified, ["customer"]);
      } else {
        assert.strictEqual(result._tag, "Failure");
        if (result._tag === "Failure") assert.strictEqual(result.failure.code, "OUTCOME_UNKNOWN");
        assert.strictEqual(synchronized, 0);
        assert.deepStrictEqual(notified, []);
      }
      assert.lengthOf(yield* db.all(app.synza_customers), 1);
      assert.lengthOf(yield* db.all(app.synza_entitlements), 1);
    }),
  );

  // @lat: [[storage#Jazz transaction acceptance]]
  // @lat: [[appEvents#Dispatch and failures]]
  it.live("retries a confirmed setup conflict without notifying or synchronizing before acceptance", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      const accepting = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined).pipe(Effect.asVoid));
      let attempts = 0;
      const order: string[] = [];
      const conflicting: JazzDb = {
        ...db,
        serializableTransaction: (body) => Effect.suspend(() => {
          attempts++;
          return db.serializableTransaction((tx) => Effect.gen(function* () {
            const value = yield* body(tx);
            if (attempts === 1) {
              return yield* new JazzWriteRejected({
                transactionId: "injected-setup-conflict",
                code: "serialization_conflict",
                reason: "Injected confirmed setup conflict.",
              });
            }
            yield* Deferred.succeed(accepting, undefined);
            yield* Deferred.await(release);
            return value;
          }));
        }),
      };
      const setup = yield* upsertCustomerWithNotification(
        conflicting, app, { id: "customer", upsertProviderCustomer: true },
        { ...provider, synchronize: () => Effect.sync(() => { order.push("provider"); }) },
        (customerId) => Effect.sync(() => { order.push(`notify:${customerId}`); }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(accepting);
      assert.strictEqual(attempts, 2);
      assert.deepStrictEqual(order, []);
      yield* Deferred.succeed(release, undefined);
      assert.deepStrictEqual(yield* Fiber.join(setup), { id: "customer" });
      assert.deepStrictEqual(order, ["notify:customer", "provider"]);
      assert.lengthOf(yield* db.all(app.synza_customers), 1);
      assert.lengthOf(yield* db.all(app.synza_subscriptions), 1);
      assert.lengthOf(yield* db.all(app.synza_entitlements), 1);
    }),
  );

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
