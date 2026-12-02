import { assert, describe, it } from "@effect/vitest";
import { DateTime, Effect } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, JazzWriteRejected, type JazzDb } from "jazz-tools/effect";

import { feature, plan } from "#catalog/catalog.model.ts";
import { acceptReadyVersions, retainCatalogVersions } from "#catalog/catalog.service.ts";
import { getCustomer, listCustomers } from "#customer/customer.query.ts";
import { upsertCustomer } from "#customer/upsertCustomer.command.ts";
import { report } from "#entitlement/entitlement.service.ts";
import { activateFreeAssignment } from "#subscription/assignment.storage.ts";

import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

const provider = {
  occupiedPlanVersions: () => Effect.succeed<readonly string[]>([]),
  synchronize: () => Effect.void,
  cleanUp: () => Effect.void,
  deleteOwnedRecords: () => Effect.void,
};
const reads = { subscriptions: () => Effect.succeed(new Map()) };
const messages = feature({ id: "messages", kind: "metered", unit: "message" });
const dashboard = feature({ id: "dashboard", kind: "boolean" });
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
        includes: [messages({ limit: 10, reset: "day" }), dashboard()],
      }),
    ],
  });
  yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected provider work."));
  return { db, version: versions[0]! };
});

describe("Customer queries with native Jazz", () => {
  // @lat: [[billingReads#Customer queries]]
  it.effect.each([
    { label: "omitted", planIds: undefined },
    { label: "empty", planIds: [] },
  ])(
    "does not evaluate invalid assignment evidence outside an unfiltered page: $label",
    ({ planIds }) =>
      Effect.gen(function* () {
        const { db } = yield* openStore();
        yield* upsertCustomer(db, app, { id: "a" }, provider);
        yield* upsertCustomer(db, app, { id: "z" }, provider);
        const unpaged = (yield* db.all(app.synza_customers.where({ customerId: "z" })))[0]!;
        const assignment = (yield* db.all(
          app.synza_subscriptions.where({ customerId: unpaged.id }),
        ))[0]!;
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_subscriptions, assignment.id, {
            activationSequence: null,
          }),
        );
        const result = yield* listCustomers(db, app, reads, { limit: 1, planIds });
        assert.deepStrictEqual(
          result.data.map((customer) => customer.id),
          ["a"],
        );
        assert.strictEqual(result.total, 2);
        assert.isTrue(result.hasMore);
        const error = yield* getCustomer(db, app, reads, { id: "z" }).pipe(Effect.flip);
        assert.strictEqual(error.code, "INTERNAL_ERROR");
      }),
  );

  // @lat: [[storage#Customer identifiers]]
  it.effect("rejects duplicate public Customer IDs consistently with get", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      yield* upsertCustomer(db, app, { id: "a" }, provider);
      yield* upsertCustomer(db, app, { id: "z" }, provider);
      const duplicate = (yield* db.all(app.synza_customers.where({ customerId: "z" })))[0]!;
      const { id: _, ...fields } = duplicate;
      yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_customers, { ...fields, metadata: {} }),
      );
      const getError = yield* getCustomer(db, app, reads, { id: "z" }).pipe(Effect.flip);
      const listError = yield* listCustomers(db, app, reads, { limit: 1 }).pipe(Effect.flip);
      assert.strictEqual(listError.code, "INTERNAL_ERROR");
      assert.strictEqual(listError.message, getError.message);
    }),
  );

  // @lat: [[billingReads#Customer queries]]
  it.effect("returns null without setup and preserves exact profile identity", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      assert.isNull(yield* getCustomer(db, app, reads, { id: "missing" }));
      assert.lengthOf(yield* db.all(app.synza_customers), 0);
      yield* upsertCustomer(
        db,
        app,
        { id: " A ", name: "Name", email: "mail", metadata: { team: "one" } },
        provider,
      );
      assert.isNull(yield* getCustomer(db, app, reads, { id: "A" }));
      const result = yield* getCustomer(db, app, reads, { id: " A " });
      assert.isNotNull(result);
      assert.deepStrictEqual(Object.keys(result!).sort(), [
        "email",
        "entitlements",
        "id",
        "metadata",
        "name",
        "subscriptions",
      ]);
      assert.strictEqual(result!.id, " A ");
      assert.strictEqual(result!.name, "Name");
      assert.deepStrictEqual(result!.metadata, { team: "one" });
      assert.deepStrictEqual(result!.subscriptions, [
        {
          planId: "free",
          phase: "assigned",
          scheduledFor: null,
          billingStatus: null,
          currentPeriodStart: null,
          currentPeriodEnd: null,
          cancelAtPeriodEnd: null,
        },
      ]);
    }),
  );

  // @lat: [[billingReads#Customer summaries]]
  // @lat: [[storage#Allowance evaluation]]
  it.effect("keeps exhausted allocations and renews all summaries without consuming", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      yield* report(db, app, {
        customerId: "customer",
        featureId: "messages",
        attemptId: "use",
        amount: 10,
      });
      const exhausted = yield* getCustomer(db, app, reads, { id: "customer" });
      assert.includeDeepMembers(exhausted!.entitlements, [
        { featureId: "dashboard", kind: "boolean" },
      ]);
      assert.strictEqual(
        exhausted!.entitlements.find((entry) => entry.kind === "metered")!.remaining,
        0n,
      );
      yield* TestClock.adjust("1 day");
      const renewed = yield* getCustomer(db, app, reads, { id: "customer" });
      assert.strictEqual(
        renewed!.entitlements.find((entry) => entry.kind === "metered")!.remaining,
        10n,
      );
      assert.lengthOf(yield* db.all(app.synza_report_receipts), 1);
      const state = yield* db.all(app.synza_entitlements);
      const customer = (yield* db.all(app.synza_customers))[0]!;
      yield* getCustomer(db, app, reads, { id: "customer" });
      assert.deepStrictEqual(yield* db.all(app.synza_entitlements), state);
      assert.strictEqual(
        (yield* db.all(app.synza_customers))[0]!.billingSequence,
        customer.billingSequence,
      );
    }),
  );

  // @lat: [[billingReads#Customer queries]]
  it.effect("orders public IDs and counts before pagination; only page customers renew", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      for (const id of ["z", "a", "m"]) yield* upsertCustomer(db, app, { id }, provider);
      const before = yield* db.all(app.synza_customers);
      yield* TestClock.adjust("1 day");
      const result = yield* listCustomers(db, app, reads, {
        limit: 1,
        offset: 1,
        planIds: ["free", "free"],
      });
      assert.deepStrictEqual(
        result.data.map((row) => row.id),
        ["m"],
      );
      assert.strictEqual(result.total, 3);
      assert.isTrue(result.hasMore);
      const after = yield* db.all(app.synza_customers);
      for (const customer of after) {
        assert.strictEqual(
          customer.billingSequence,
          before.find((row) => row.id === customer.id)!.billingSequence,
        );
      }
      const allocations = yield* db.all(app.synza_entitlements);
      const meteredFeature = (yield* db.all(
        app.synza_features.where({ featureId: "messages" }),
      ))[0]!;
      for (const customer of after) {
        const allocation = allocations.find(
          (row) => row.customerId === customer.id && row.featureId === meteredFeature.id,
        );
        assert.strictEqual(allocation?.periodOrdinal, customer.customerId === "m" ? 1n : 0n);
      }
      assert.deepStrictEqual(yield* listCustomers(db, app, reads, { planIds: ["unknown"] }), {
        data: [],
        total: 0,
        hasMore: false,
        limit: 50,
        offset: 0,
      });
      const beyond = yield* listCustomers(db, app, reads, { offset: 99 });
      assert.strictEqual(beyond.total, 3);
      assert.deepStrictEqual(beyond.data, []);
      assert.isFalse(beyond.hasMore);
    }),
  );

  // @lat: [[customers#Removal]]
  it.effect("reads a removing Customer without eligible access or maintenance", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      const customer = (yield* db.all(app.synza_customers))[0]!;
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_customers, customer.id, { removalId: crypto.randomUUID() }),
      );
      const before = yield* db.all(app.synza_entitlements);
      yield* TestClock.adjust("1 day");
      const result = yield* getCustomer(db, app, reads, { id: "customer" });
      assert.strictEqual(result!.id, "customer");
      assert.deepStrictEqual(result!.entitlements, []);
      assert.deepStrictEqual(yield* db.all(app.synza_entitlements), before);
    }),
  );

  it.effect("validates pagination integers without imposing a safe-integer limit", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      for (const input of [
        { limit: 0 },
        { offset: -1 },
        { limit: 1.5 },
        { offset: Infinity },
        { limit: null },
      ]) {
        const error = yield* listCustomers(db, app, reads, input as never).pipe(Effect.flip);
        assert.strictEqual(error.code, "INVALID_INPUT");
      }
      assert.deepStrictEqual((yield* listCustomers(db, app, reads, { limit: 2 ** 54 })).data, []);
      const error = yield* getCustomer(db, app, reads, { id: "\0" }).pipe(Effect.flip);
      assert.strictEqual(error.code, "INVALID_INPUT");
    }),
  );

  // @lat: [[billingReads#Customer summaries]]
  it.effect(
    "keeps assignment observations separate and excludes scheduled targets from Plan filtering",
    () =>
      Effect.gen(function* () {
        const { db } = yield* openStore();
        yield* upsertCustomer(db, app, { id: "customer" }, provider);
        const customer = (yield* db.all(app.synza_customers))[0]!;
        const source = (yield* db.all(app.synza_subscriptions))[0]!;
        const versions = yield* retainCatalogVersions(db, app, {
          plans: [plan({ id: "target", group: "main", includes: [] })],
        });
        const now = yield* DateTime.nowAsDate;
        const scheduledFor = new Date(now.getTime() + 86_400_000);
        const target = yield* db.serializableTransaction((tx) =>
          tx.insert(app.synza_subscriptions, {
            customerId: customer.id,
            planVersionId: versions[0]!.id,
            sourceAssignmentId: source.id,
            phase: "scheduled",
            scheduledFor,
          }),
        );
        const observedReads = {
          subscriptions: () =>
            Effect.succeed(
              new Map([
                [
                  source.id,
                  {
                    billingStatus: "trialing",
                    currentPeriodStart: now,
                    currentPeriodEnd: scheduledFor,
                    cancelAtPeriodEnd: false,
                  },
                ],
              ]),
            ),
        };
        const result = yield* getCustomer(db, app, observedReads, { id: "customer" });
        assert.deepStrictEqual(
          result!.subscriptions.find((entry) => entry.planId === "target"),
          {
            planId: "target",
            phase: "scheduled",
            scheduledFor,
            billingStatus: null,
            currentPeriodStart: null,
            currentPeriodEnd: null,
            cancelAtPeriodEnd: null,
          },
        );
        assert.deepStrictEqual(
          result!.subscriptions.find((entry) => entry.planId === "free"),
          {
            planId: "free",
            phase: "assigned",
            scheduledFor: null,
            billingStatus: "trialing",
            currentPeriodStart: now,
            currentPeriodEnd: scheduledFor,
            cancelAtPeriodEnd: false,
          },
        );
        assert.strictEqual(
          (yield* listCustomers(db, app, reads, { planIds: ["target"] })).total,
          0,
        );
        // An accepted target before its effective instant is still scheduled for reads.
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_subscriptions, source.id, {
              phase: "ended",
              endedAt: scheduledFor,
              endSequence: customer.billingSequence + 1n,
            });
            yield* tx.update(app.synza_subscriptions, target.id, {
              phase: "assigned",
              effectiveAt: scheduledFor,
              activationSequence: customer.billingSequence + 1n,
              coverageEndsAt: null,
            });
            yield* tx.update(app.synza_customers, customer.id, {
              billingSequence: customer.billingSequence + 1n,
            });
          }),
        );
        assert.strictEqual(
          (yield* listCustomers(db, app, reads, { planIds: ["target"] })).total,
          0,
        );
        yield* TestClock.adjust("1 day");
        assert.strictEqual(
          (yield* listCustomers(db, app, reads, { planIds: ["target"] })).total,
          1,
        );
      }),
  );

  // @lat: [[billingReads#Customer queries]]
  // @lat: [[billingReads#Customer summaries]]
  it.effect(
    "matches logical Plans across versions and keeps uncovered assignments without access",
    () =>
      Effect.gen(function* () {
        const { db } = yield* openStore();
        yield* upsertCustomer(db, app, { id: "customer" }, provider);
        const versions = yield* retainCatalogVersions(db, app, {
          plans: [
            plan({
              id: "free",
              group: "main",
              isDefault: true,
              includes: [messages({ limit: 20, reset: "day" })],
            }),
          ],
        });
        yield* acceptReadyVersions(db, app, versions, () =>
          Effect.die("Unexpected provider work."),
        );
        yield* upsertCustomer(db, app, { id: "second" }, provider);
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            for (const assignment of yield* tx.all(app.synza_subscriptions)) {
              yield* tx.update(app.synza_subscriptions, assignment.id, {
                coverageEndsAt: new Date(assignment.effectiveAt!.getTime() + 1),
              });
            }
          }),
        );
        yield* TestClock.adjust("1 second");
        const result = yield* listCustomers(db, app, reads, { planIds: ["free"] });
        assert.strictEqual(result.total, 2);
        assert.lengthOf(result.data, 2);
        for (const summary of result.data) {
          assert.lengthOf(summary.subscriptions, 1);
          assert.deepStrictEqual(summary.entitlements, []);
        }
      }),
  );

  // @lat: [[allowances#Replacement policies]]
  it.effect.each(["fresh", "continue"] as const)(
    "returns replacement accounting without exposing ended history: %s",
    (replacementPolicy) =>
      Effect.gen(function* () {
        const { db } = yield* openStore();
        yield* upsertCustomer(db, app, { id: "customer" }, provider);
        yield* report(db, app, {
          customerId: "customer",
          featureId: "messages",
          attemptId: "use",
          amount: 4,
        });
        const customer = (yield* db.all(app.synza_customers))[0]!;
        const source = (yield* db.all(app.synza_subscriptions))[0]!;
        const versions = yield* retainCatalogVersions(db, app, {
          plans: [
            plan({
              id: "replacement",
              group: "main",
              includes: [messages({ limit: 20, reset: "day", replacementPolicy })],
            }),
          ],
        });
        yield* acceptReadyVersions(db, app, versions, () =>
          Effect.die("Unexpected provider work."),
        );
        yield* TestClock.adjust("1 hour");
        const now = yield* DateTime.nowAsDate;
        yield* db.serializableTransaction((tx) =>
          activateFreeAssignment(tx, app, {
            customerRowId: customer.id,
            planVersionId: versions[0]!.id,
            sourceAssignmentId: source.id,
            now,
          }),
        );
        const result = yield* getCustomer(db, app, reads, { id: "customer" });
        assert.deepStrictEqual(
          result!.subscriptions.map((entry) => entry.planId),
          ["replacement"],
        );
        assert.lengthOf(result!.entitlements, 1);
        assert.deepStrictEqual(result!.entitlements[0], {
          featureId: "messages",
          kind: "metered",
          limit: 20n,
          resetInterval: "day",
          resetAt: new Date(
            (replacementPolicy === "fresh" ? now : source.effectiveAt!).getTime() + 86_400_000,
          ),
          remaining: replacementPolicy === "fresh" ? 20n : 16n,
        });
        assert.lengthOf(yield* db.all(app.synza_report_receipts), 1);
      }),
  );

  // @lat: [[storage#Jazz transaction acceptance]]
  it.effect("does not return or persist a summary when its transaction fails", () =>
    Effect.gen(function* () {
      const { db } = yield* openStore();
      yield* upsertCustomer(db, app, { id: "customer" }, provider);
      const before = yield* db.all(app.synza_entitlements);
      const customerBefore = yield* db.all(app.synza_customers);
      yield* TestClock.adjust("1 day");
      const rejectedDb: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body(tx).pipe(
              Effect.andThen(
                Effect.fail(
                  new JazzWriteRejected({
                    transactionId: crypto.randomUUID(),
                    code: "permission_denied",
                    reason: "Injected rejection.",
                  }),
                ),
              ),
            ),
          ),
      };
      const error = yield* getCustomer(rejectedDb, app, reads, { id: "customer" }).pipe(
        Effect.flip,
      );
      assert.strictEqual(error.code, "INTERNAL_ERROR");
      assert.deepStrictEqual(yield* db.all(app.synza_entitlements), before);
      assert.deepStrictEqual(yield* db.all(app.synza_customers), customerBefore);
    }),
  );
});
