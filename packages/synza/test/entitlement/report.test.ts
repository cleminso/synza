import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { createJazz, memory, sqlite, type JazzStore } from "jazz-tools/backend";
import { Jazz, JazzError, JazzWriteRejected, type JazzDb } from "jazz-tools/effect";

import { check, feature, plan, report, SynzaError } from "synza";
import {
  acceptReadyVersions,
  check as checkEffect,
  report as reportEffect,
  retainCatalogVersions,
  upsertCustomer,
} from "synza/effect";

import { readReceiptResult } from "../../src/entitlement/entitlement.read.ts";
import { activateFreeAssignment } from "../../src/subscription/assignment.storage.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

const tables = app;
const customerId = "usage-customer";
const messages = feature({ id: "messages", kind: "metered", unit: "message" });
const images = feature({ id: "images", kind: "metered", unit: "image" });

// No provider assignments exist in these local free-Plan tests. This NOOP
// provider double does not contact Stripe or establish provider guarantees.
const provider = {
  occupiedPlanVersions: () => Effect.succeed([]),
  synchronize: () => Effect.void,
  cleanUp: () => Effect.void,
  deleteOwnedRecords: () => Effect.void,
};

const openStore = Effect.fnUntraced(function* (store: JazzStore) {
  // Register cleanup before ready(), so startup failures also close the backend.
  // Do not use an owning Jazz layer: close failures must remain visible.
  const backend = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store })),
    (value) => Effect.promise(() => value.close()),
  );
  yield* Effect.promise(() => backend.ready());
  return Jazz.fromDb(backend.db);
});

const accountingState = Effect.fnUntraced(function* (db: JazzDb) {
  return {
    customers: yield* db.all(tables.synza_customers.orderBy("id")),
    assignments: yield* db.all(tables.synza_subscriptions.orderBy("id")),
    entitlements: yield* db.all(tables.synza_entitlements.orderBy("id")),
    receipts: yield* db.all(tables.synza_report_receipts.orderBy("id")),
  };
});

// @lat: [[customers#Free defaults]]
// @lat: [[allowances#Renewal boundaries]]
const seedActiveAllowance = Effect.fnUntraced(function* (db: JazzDb) {
  const versions = yield* retainCatalogVersions(db, tables, {
    plans: [
      plan({
        id: "free",
        group: "main",
        isDefault: true,
        includes: [messages({ limit: 10, reset: "year" }), images({ limit: 10, reset: "year" })],
      }),
    ],
  });
  yield* acceptReadyVersions(db, tables, versions, () =>
    Effect.die(new Error("A free Plan must not require paid-version evidence.")),
  );
  yield* upsertCustomer(db, tables, { id: customerId }, provider);
  const state = yield* accountingState(db);
  assert.strictEqual(state.customers.length, 1);
  assert.strictEqual(state.assignments.length, 1);
  const assignment = state.assignments[0]!;
  assert.strictEqual(assignment.customerId, state.customers[0]!.id);
  assert.strictEqual(assignment.planVersionId, versions[0]!.id);
  assert.strictEqual(assignment.phase, "assigned");
  assert.isNotNull(assignment.activationSequence);
  assert.isNotNull(assignment.effectiveAt);
  assert.isNull(assignment.coverageEndsAt);
  assert.strictEqual(state.entitlements.length, 2);
  for (const entitlement of state.entitlements) {
    assert.strictEqual(entitlement.subscriptionId, assignment.id);
    assert.isTrue(entitlement.periodGranted);
    assert.strictEqual(entitlement.baseConsumed, 0n);
    assert.deepStrictEqual(entitlement.anchorAt, assignment.effectiveAt);
    assert.isString(entitlement.periodId);
  }
  assert.deepStrictEqual(
    yield* checkEffect(db, tables, { customerId, featureId: "messages", required: 10 }),
    { allowed: true, balance: { remaining: 10n } },
  );
});

const assertMessageConsumption = Effect.fnUntraced(function* (
  db: JazzDb,
  attemptId: string,
  quantity: bigint,
) {
  const receipts = yield* db.all(tables.synza_report_receipts.where({ attemptId }));
  assert.strictEqual(receipts.length, 1);
  const receipt = receipts[0]!;
  const features = yield* db.all(tables.synza_features.where({ featureId: "messages" }));
  assert.strictEqual(features.length, 1);
  assert.strictEqual(receipt.featureId, features[0]!.id);
  assert.strictEqual(receipt.amount, quantity);
  assert.strictEqual(receipt.success, true);
  assert.strictEqual(readReceiptResult(receipt).consumed, quantity);
  const entitlements = yield* db.all(
    tables.synza_entitlements.where({ featureId: receipt.featureId }),
  );
  assert.strictEqual(entitlements.length, 1);
  const entitlement = entitlements[0]!;
  assert.strictEqual(entitlement.customerId, receipt.customerId);
  assert.strictEqual(entitlement.baseConsumed, quantity);
  assert.isTrue(entitlement.periodGranted);
  assert.notProperty(entitlement, "accountingEvents");
  assert.notProperty(receipt, "deductions");
  return receipt;
});

describe("Usage report acceptance with native Jazz", () => {
  // @lat: [[allowances#Report identity and replay]]
  it.live("accepts concurrent identical reports once without an attribution ledger", () =>
    Effect.gen(function* () {
      const db = yield* openStore(memory());
      yield* seedActiveAllowance(db);
      const input = {
        customerId,
        featureId: "messages",
        attemptId: "same-attempt",
        amount: 7,
      };
      const results = yield* Effect.promise(() =>
        Promise.all([report(db, tables, input), report(db, tables, input)]),
      );
      assert.deepStrictEqual(results, [
        { success: true, consumed: 7n },
        { success: true, consumed: 7n },
      ]);
      const accepted = yield* accountingState(db);
      assert.lengthOf(accepted.receipts, 1);
      yield* assertMessageConsumption(db, input.attemptId, 7n);
      assert.deepStrictEqual(
        yield* checkEffect(db, tables, { customerId, featureId: "messages" }),
        { allowed: true, balance: { remaining: 3n } },
      );
    }),
  );

  // @lat: [[allowances#Report identity and replay]]
  // @lat: [[storage#Report acceptance]]
  it.effect("accepts one intent when the same report identity races across disjoint Features", () =>
    Effect.gen(function* () {
      const db = yield* openStore(memory());
      yield* seedActiveAllowance(db);
      const before = yield* accountingState(db);
      const losingInput = {
        customerId,
        featureId: "messages",
        attemptId: "cross-feature-race",
        amount: 7,
      };
      const winningInput = { ...losingInput, featureId: "images" };
      let competingReportAccepted = false;
      const competingDb: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              const result = yield* body(tx);
              if (!competingReportAccepted) {
                // Both decisions read an unbound identity and stage disjoint deductions.
                // Commit the other Feature before this transaction reaches acceptance.
                assert.deepStrictEqual(
                  yield* reportEffect(db, tables, winningInput).pipe(Effect.orDie),
                  { success: true, consumed: 7n },
                );
                competingReportAccepted = true;
              }
              return result;
            }),
          ),
      };
      const error = yield* Effect.flip(reportEffect(competingDb, tables, losingInput));
      assert.strictEqual(error.code, "CONFLICT");
      assert.isTrue(competingReportAccepted);
      const accepted = yield* accountingState(db);
      assert.lengthOf(accepted.receipts, 1);
      const receipt = accepted.receipts[0]!;
      assert.strictEqual(receipt.customerId, before.customers[0]!.id);
      assert.strictEqual(receipt.attemptId, winningInput.attemptId);
      assert.strictEqual(receipt.amount, 7n);
      assert.deepStrictEqual(readReceiptResult(receipt), { success: true, consumed: 7n });
      assert.deepStrictEqual(accepted.customers, before.customers);
      assert.deepStrictEqual(accepted.assignments, before.assignments);
      assert.lengthOf(accepted.entitlements, before.entitlements.length);
      for (const entitlement of accepted.entitlements) {
        const original = before.entitlements.find((row) => row.id === entitlement.id)!;
        assert.deepStrictEqual(entitlement, {
          ...original,
          baseConsumed: entitlement.featureId === receipt.featureId ? 7n : 0n,
        });
      }
      assert.lengthOf(
        accepted.entitlements.filter((row) => row.baseConsumed === 7n),
        1,
      );
      assert.deepStrictEqual(
        yield* checkEffect(db, tables, { customerId, featureId: "messages" }),
        { allowed: true, balance: { remaining: 10n } },
      );
      assert.deepStrictEqual(yield* checkEffect(db, tables, { customerId, featureId: "images" }), {
        allowed: true,
        balance: { remaining: 3n },
      });
      assert.deepStrictEqual(yield* reportEffect(db, tables, winningInput), {
        success: true,
        consumed: 7n,
      });
      assert.strictEqual(
        (yield* Effect.flip(reportEffect(db, tables, losingInput))).code,
        "CONFLICT",
      );
      assert.deepStrictEqual(yield* accountingState(db), accepted);
    }),
  );

  // @lat: [[allowances#Report identity and replay]]
  it.effect("replays a refusal after renewal without consuming the new allowance", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.UTC(2024, 0, 1));
      const db = yield* openStore(memory());
      yield* seedActiveAllowance(db);
      yield* reportEffect(db, tables, {
        customerId,
        featureId: "messages",
        attemptId: "exhaust",
        amount: 10,
      });
      const input = { customerId, featureId: "messages", attemptId: "refused" };
      assert.deepStrictEqual(yield* reportEffect(db, tables, input), {
        success: false,
        consumed: 0n,
      });
      yield* TestClock.setTime(Date.UTC(2025, 0, 1));
      assert.deepStrictEqual(
        yield* checkEffect(db, tables, { customerId, featureId: "messages" }),
        { allowed: true, balance: { remaining: 10n } },
      );
      const renewed = yield* accountingState(db);
      assert.deepStrictEqual(yield* reportEffect(db, tables, input), {
        success: false,
        consumed: 0n,
      });
      assert.deepStrictEqual(yield* accountingState(db), renewed);
    }),
  );

  // @lat: [[storage#Report acceptance]]
  it.live("recovers an accepted result after lost confirmation without another deduction", () =>
    Effect.gen(function* () {
      const db = yield* openStore(memory());
      yield* seedActiveAllowance(db);
      const uncertainDb: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction(body).pipe(
            Effect.flatMap(() =>
              Effect.fail(
                new JazzError({
                  operation: "serializableTransaction",
                  cause: "Injected lost confirmation after authority acceptance.",
                }),
              ),
            ),
          ),
      };
      const input = { customerId, featureId: "messages", attemptId: "lost-confirmation" };
      assert.deepStrictEqual(yield* reportEffect(uncertainDb, tables, input), {
        success: true,
        consumed: 1n,
      });
      yield* assertMessageConsumption(db, input.attemptId, 1n);
      const accepted = yield* accountingState(db);
      assert.lengthOf(accepted.receipts, 1);
      assert.deepStrictEqual(yield* reportEffect(db, tables, input), {
        success: true,
        consumed: 1n,
      });
      assert.deepStrictEqual(yield* accountingState(db), accepted);
    }),
  );

  // @lat: [[storage#Report acceptance]]
  // @lat: [[allowances#Replacement policies]]
  it.effect("preserves Continue consumption when replacement commits before a report retry", () =>
    Effect.gen(function* () {
      const decisionAt = Date.UTC(2024, 0, 2);
      const replacementAt = decisionAt + 1000;
      yield* TestClock.setTime(Date.UTC(2024, 0, 1));
      const db = yield* openStore(memory());
      yield* seedActiveAllowance(db);
      const previousInput = {
        customerId,
        featureId: "messages",
        attemptId: "before-continue",
        amount: 3,
      };
      const previousResult = yield* reportEffect(db, tables, previousInput);
      assert.deepStrictEqual(previousResult, { success: true, consumed: 3n });
      const previousReceipt = yield* assertMessageConsumption(db, previousInput.attemptId, 3n);
      const versions = yield* retainCatalogVersions(db, tables, {
        plans: [
          plan({
            id: "continued",
            group: "main",
            includes: [messages({ limit: 10, reset: "year", replacementPolicy: "continue" })],
          }),
        ],
      });
      yield* acceptReadyVersions(db, tables, versions, () =>
        Effect.die(new Error("A free Plan must not require paid-version evidence.")),
      );
      const before = yield* accountingState(db);
      yield* TestClock.setTime(decisionAt);
      let replaced: typeof before | undefined;
      let targetId: string | undefined;
      const competingDb: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              const result = yield* body(tx);
              if (replaced === undefined) {
                yield* TestClock.setTime(replacementAt);
                // Commit Continue after report staging, before report acceptance.
                targetId = yield* db
                  .serializableTransaction((replacementTx) =>
                    activateFreeAssignment(replacementTx, tables, {
                      customerRowId: before.customers[0]!.id,
                      planVersionId: versions[0]!.id,
                      sourceAssignmentId: before.assignments[0]!.id,
                      now: new Date(replacementAt),
                    }),
                  )
                  .pipe(Effect.orDie);
                replaced = yield* accountingState(db);
              }
              return result;
            }),
          ),
      };
      const input = { customerId, featureId: "messages", attemptId: "replacement-race", amount: 7 };
      const result = yield* reportEffect(competingDb, tables, input);
      assert.isDefined(replaced);
      assert.isDefined(targetId);
      assert.deepStrictEqual(result, { success: true, consumed: 7n });
      const accepted = yield* accountingState(db);
      assert.lengthOf(accepted.receipts, before.receipts.length + 1);
      const receipt = accepted.receipts.find((row) => row.attemptId === input.attemptId)!;
      assert.deepStrictEqual(readReceiptResult(receipt), result);
      const target = accepted.entitlements.find((row) => row.subscriptionId === targetId)!;
      const originalTarget = replaced!.entitlements.find((row) => row.id === target.id)!;
      assert.strictEqual(target.periodId, originalTarget.periodId);
      assert.strictEqual(originalTarget.baseConsumed, 3n);
      assert.strictEqual(target.baseConsumed, 10n);
      assert.deepStrictEqual(
        accepted.entitlements.filter((row) => row.id !== target.id),
        replaced!.entitlements.filter((row) => row.id !== target.id),
      );
      assert.deepStrictEqual(
        yield* checkEffect(db, tables, { customerId, featureId: "messages" }),
        { allowed: false, balance: { remaining: 0n } },
      );
      assert.deepStrictEqual(
        accepted.receipts.find((row) => row.id === previousReceipt.id),
        previousReceipt,
      );
      assert.deepStrictEqual(yield* reportEffect(db, tables, previousInput), previousResult);
      assert.deepStrictEqual(yield* accountingState(db), accepted);
      assert.deepStrictEqual(yield* reportEffect(db, tables, input), {
        success: true,
        consumed: 7n,
      });
      assert.deepStrictEqual(yield* accountingState(db), accepted);
    }),
  );

  // @lat: [[allowances#Report decision time]]
  // @lat: [[storage#Report acceptance]]
  it.effect.each([2, 5, 11])(
    "samples fresh time after a rejected renewal attempt for %i units",
    (amount) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.UTC(2024, 0, 1));
        const db = yield* openStore(memory());
        yield* seedActiveAllowance(db);
        yield* reportEffect(db, tables, {
          customerId,
          featureId: "messages",
          attemptId: "earlier-consumption",
          amount: 7,
        });
        const before = yield* accountingState(db);
        const previousReceipt = before.receipts[0]!;
        const previousEntitlement = before.entitlements.find(
          (row) => row.featureId === previousReceipt.featureId,
        )!;
        const entitlementId = previousEntitlement.id;
        const renewalAt = Date.UTC(2025, 0, 1);
        const decidedAt = renewalAt - 1;
        yield* TestClock.setTime(decidedAt - 1000);
        let conflictInjected = false;
        // Real Jazz rolls back the staged decision; only the conflict and clock advance are doubles.
        const conflictingDb: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              Effect.gen(function* () {
                // Delay the first decision so request arrival cannot supply its timestamp.
                if (!conflictInjected) yield* TestClock.setTime(decidedAt);
                const result = yield* body(tx);
                if (!conflictInjected) {
                  conflictInjected = true;
                  yield* TestClock.setTime(renewalAt);
                  return yield* new JazzWriteRejected({
                    transactionId: "injected-report-conflict",
                    code: "serialization_conflict",
                    reason: "Injected conflict after report staging.",
                  });
                }
                return result;
              }),
            ),
        };
        const input = { customerId, featureId: "messages", attemptId: "retried-report", amount };
        const operation = reportEffect(conflictingDb, tables, input);
        const result = yield* operation;
        assert.deepStrictEqual(result, {
          success: amount <= 10,
          consumed: amount <= 10 ? BigInt(amount) : 0n,
        });
        const accepted = yield* accountingState(db);
        const receipt = accepted.receipts.find((row) => row.attemptId === input.attemptId)!;
        assert.isTrue(conflictInjected);
        assert.strictEqual(accepted.receipts.length, 2);
        assert.deepStrictEqual(
          accepted.receipts.find((row) => row.id === previousReceipt.id),
          previousReceipt,
        );
        assert.deepStrictEqual(readReceiptResult(receipt), result);
        assert.strictEqual(
          accepted.customers[0]!.billingSequence,
          before.customers[0]!.billingSequence,
        );
        const entitlement = accepted.entitlements.find((row) => row.id === entitlementId)!;
        assert.notStrictEqual(entitlement.periodId, previousEntitlement.periodId);
        assert.strictEqual(entitlement.baseConsumed, result.consumed);
        assert.isTrue(entitlement.periodGranted);
        assert.deepStrictEqual(entitlement.anchorAt, previousEntitlement.anchorAt);
        assert.strictEqual(entitlement.periodOrdinal, 1n);
        assert.deepStrictEqual(
          accepted.entitlements.filter((row) => row.id !== entitlementId),
          before.entitlements.filter((row) => row.id !== entitlementId),
        );

        assert.deepStrictEqual(
          yield* checkEffect(db, tables, { customerId, featureId: "messages" }),
          {
            allowed: true,
            balance: { remaining: 10n - result.consumed },
          },
        );
        assert.deepStrictEqual(yield* operation, result);
        assert.deepStrictEqual(yield* Effect.promise(() => report(db, tables, input)), result);
        assert.deepStrictEqual(yield* accountingState(db), accepted);
        assert.deepStrictEqual(
          yield* reportEffect(db, tables, { ...input, attemptId: "after-renewal", amount: 5 }),
          { success: true, consumed: 5n },
        );
        const afterFollowUp = yield* accountingState(db);
        const newReceipt = afterFollowUp.receipts.find((row) => row.attemptId === "after-renewal")!;
        assert.deepStrictEqual(readReceiptResult(newReceipt), { success: true, consumed: 5n });
        assert.strictEqual(
          afterFollowUp.entitlements.find((row) => row.id === entitlementId)!.baseConsumed,
          result.consumed + 5n,
        );
      }),
  );

  // @lat: [[allowances#Report identity and replay]]
  // A rejected transaction leaves no decision to replay on a new execution.
  it.effect("samples fresh time when the same report Effect runs again after rollback", () =>
    Effect.gen(function* () {
      const startedAt = Date.UTC(2024, 0, 1);
      yield* TestClock.setTime(startedAt);
      const db = yield* openStore(memory());
      yield* seedActiveAllowance(db);
      yield* reportEffect(db, tables, {
        customerId,
        featureId: "messages",
        attemptId: "earlier-consumption",
        amount: 7,
      });
      const before = yield* accountingState(db);
      let reject = true;
      const rejectingDb: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              const result = yield* body(tx);
              if (reject) {
                reject = false;
                return yield* new JazzWriteRejected({
                  transactionId: "injected-report-rejection",
                  code: "permission_denied",
                  reason: "Injected rejection after report staging.",
                });
              }
              return result;
            }),
          ),
      };
      const operation = reportEffect(rejectingDb, tables, {
        customerId,
        featureId: "messages",
        attemptId: "reexecuted-report",
        amount: 5,
      });
      const error = yield* Effect.flip(operation);
      assert.strictEqual(error.code, "INTERNAL_ERROR");
      assert.deepStrictEqual(yield* accountingState(db), before);
      yield* TestClock.setTime(Date.UTC(2025, 0, 1));
      assert.deepStrictEqual(yield* operation, { success: true, consumed: 5n });
      yield* assertMessageConsumption(db, "reexecuted-report", 5n);
      const renewed = yield* accountingState(db);
      const receipt = renewed.receipts.find((row) => row.attemptId === "reexecuted-report")!;
      assert.strictEqual(
        renewed.entitlements.find((row) => row.featureId === receipt.featureId)!.periodOrdinal,
        1n,
      );
    }),
  );

  // @lat: [[reportUsage#Reporting scenarios#Normalize amount and reject changed intent]]
  // @lat: [[allowances#Report identity and replay]]
  it.live("replays omitted amount as explicit 1 and preserves accounting on changed intent", () =>
    Effect.gen(function* () {
      const db = yield* openStore(memory());
      yield* seedActiveAllowance(db);
      const input = { customerId, featureId: "messages", attemptId: "request-42" };
      const result = yield* Effect.promise(() => report(db, tables, input));
      assert.deepStrictEqual(result, { success: true, consumed: 1n });
      const receipt = yield* assertMessageConsumption(db, input.attemptId, 1n);
      const accepted = yield* accountingState(db);

      assert.deepStrictEqual(yield* reportEffect(db, tables, { ...input, amount: 1 }), result);
      assert.deepStrictEqual(yield* accountingState(db), accepted);
      for (const changed of [
        { ...input, amount: 2 },
        { ...input, featureId: "images" },
      ]) {
        const error = yield* Effect.promise(() =>
          report(db, tables, changed).catch((error: unknown) => error),
        );
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "CONFLICT");
        assert.deepStrictEqual(yield* accountingState(db), accepted);
      }
      assert.strictEqual(accepted.receipts.length, 1);
      assert.strictEqual(accepted.receipts[0]!.id, receipt.id);
      assert.deepStrictEqual(
        yield* Effect.promise(() => check(db, tables, { customerId, featureId: "messages" })),
        { allowed: true, balance: { remaining: 9n } },
      );
      assert.deepStrictEqual(yield* checkEffect(db, tables, { customerId, featureId: "images" }), {
        allowed: true,
        balance: { remaining: 10n },
      });
    }),
  );

  // @lat: [[reportUsage#Reporting scenarios#Competing reports with insufficient allowance]]
  // @lat: [[storage#Report acceptance]]
  it.live("accepts only one of two competing 7-unit reports against 10 units", () =>
    Effect.gen(function* () {
      const db = yield* openStore(memory());
      yield* seedActiveAllowance(db);
      const inputs = ["attempt-a", "attempt-b"].map((attemptId) => ({
        customerId,
        featureId: "messages",
        attemptId,
        amount: 7,
      }));
      const results = yield* Effect.promise(() =>
        Promise.all(inputs.map((input) => report(db, tables, input))),
      );
      assert.strictEqual(results.filter((result) => result.success).length, 1);
      assert.strictEqual(results.filter((result) => !result.success).length, 1);
      assert.strictEqual(
        results.reduce((sum, result) => sum + result.consumed, 0n),
        7n,
      );
      const accepted = yield* accountingState(db);
      assert.strictEqual(accepted.receipts.length, 2);
      assert.strictEqual(new Set(accepted.receipts.map((receipt) => receipt.id)).size, 2);
      for (const [index, input] of inputs.entries()) {
        const receipt = accepted.receipts.find((row) => row.attemptId === input.attemptId)!;
        assert.isDefined(receipt);
        assert.strictEqual(receipt.amount, 7n);
        assert.deepStrictEqual(readReceiptResult(receipt), results[index]);
        if (receipt.success) {
          yield* assertMessageConsumption(db, input.attemptId, 7n);
        } else {
          assert.deepStrictEqual(results[index], { success: false, consumed: 0n });
          assert.strictEqual(readReceiptResult(receipt).consumed, 0n);
        }
        assert.deepStrictEqual(yield* reportEffect(db, tables, input), results[index]);
      }
      assert.deepStrictEqual(yield* accountingState(db), accepted);
      assert.deepStrictEqual(
        yield* checkEffect(db, tables, { customerId, featureId: "messages" }),
        { allowed: true, balance: { remaining: 3n } },
      );
    }),
  );

  // @lat: [[allowances#Report identity and replay]]
  // @lat: [[storage#Report acceptance]]
  // A clean same-process reopen tests persistence, not crash recovery.
  it.live("replays the same receipt after clean SQLite close and same-store reopen", () =>
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "synza-report-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
      );
      const input = { customerId, featureId: "messages", attemptId: "persistent-report" };
      const accepted = yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openStore(sqlite({ path: directory, blobs: "sqlite" }));
          yield* seedActiveAllowance(db);
          assert.deepStrictEqual(yield* reportEffect(db, tables, input), {
            success: true,
            consumed: 1n,
          });
          yield* assertMessageConsumption(db, input.attemptId, 1n);
          return yield* accountingState(db);
        }),
      );
      const db = yield* openStore(sqlite({ path: directory, blobs: "sqlite" }));
      assert.deepStrictEqual(yield* accountingState(db), accepted);
      assert.deepStrictEqual(
        yield* Effect.promise(() => report(db, tables, { ...input, amount: 1 })),
        { success: true, consumed: 1n },
      );
      assert.deepStrictEqual(yield* accountingState(db), accepted);
      const receipt = yield* assertMessageConsumption(db, input.attemptId, 1n);
      assert.strictEqual(receipt.id, accepted.receipts[0]!.id);
      assert.strictEqual(accepted.receipts.length, 1);
      assert.deepStrictEqual(
        yield* Effect.promise(() => check(db, tables, { customerId, featureId: "messages" })),
        { allowed: true, balance: { remaining: 9n } },
      );
    }),
  );
});
