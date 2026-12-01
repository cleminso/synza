import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz } from "jazz-tools/effect";

import { allowanceAt, eligibleAt } from "../../src/entitlement/accounting.model.ts";
import { SynzaError } from "../../src/error/synzaError.ts";
import {
  activatePaidAssignment,
  extendAssignmentCoverage,
} from "../../src/subscription/assignment.storage.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import permissions from "../fixtures/generatedHost/jazz.permissions.json" with { type: "json" };

const at = (day: number) => new Date(Date.UTC(2024, 0, day));

// Native storage without provider calls. Integration
// suites own payment verification and atomic allocation acceptance.
const seed = Effect.fnUntraced(function* () {
  const backend = yield* Effect.acquireRelease(
    Effect.sync(() => createJazz({ app, permissions, store: memory() })),
    (value) => Effect.promise(() => value.close()),
  );
  yield* Effect.promise(() => backend.ready());
  const db = Jazz.fromDb(backend.db);
  const customer = yield* db.insert(app.synza_customers, {
    customerId: "customer",
    recordedAt: at(1),
    updatedAt: at(1),
  });
  const version = yield* db.insert(app.synza_products, {
    planId: "paid",
    version: 1n,
    amountMinor: 2000n,
    currency: "usd",
    billingInterval: "month",
    taxTreatment: "exclusive",
    publishedAt: at(1),
    recordedAt: at(1),
    updatedAt: at(1),
  });
  const assignmentId = yield* db.serializableTransaction((tx) =>
    activatePaidAssignment(tx, app, {
      customerRowId: customer.id,
      planVersionId: version.id,
      sourceAssignmentId: null,
      now: at(1),
      verifiedCoverage: { startsAt: at(0), endsAt: at(2), verifiedAt: at(1) },
    }),
  );
  const extend = (startsAt: Date, endsAt: Date, verifiedAt = at(3)) =>
    db.serializableTransaction((tx) =>
      extendAssignmentCoverage(tx, app, {
        customerRowId: customer.id,
        assignmentId,
        now: at(3),
        verifiedCoverage: { startsAt, endsAt, verifiedAt },
      }),
    );
  const state = () =>
    Effect.gen(function* () {
      return {
        assignments: yield* db.all(app.synza_subscriptions),
        customers: yield* db.all(app.synza_customers),
        entitlements: yield* db.all(app.synza_entitlements),
      };
    });
  return { db, assignmentId, extend, state };
});

// @lat: [[subscriptions#Late confirmation of existing coverage]]
describe("native continuous assignment coverage", () => {
  it.effect(
    "stores native dates, derives the start from activation, and extends contiguously",
    () =>
      Effect.gen(function* () {
        const { extend, state } = yield* seed();
        const before = yield* state();
        const assigned = before.assignments[0]!;
        assert.deepStrictEqual(assigned.effectiveAt, at(1));
        assert.deepStrictEqual(assigned.coverageEndsAt, at(2));
        assert.isFalse(eligibleAt(assigned, at(0)));
        assert.isFalse(eligibleAt(assigned, at(2)));
        yield* extend(at(2), at(4));
        const after = yield* state();
        assert.deepStrictEqual(after.assignments[0]!.coverageEndsAt, at(4));
        assert.deepStrictEqual(after.assignments[0]!.effectiveAt, at(1));
        assert.strictEqual(after.customers[0]!.billingSequence, 2n);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        yield* extend(at(1), at(2));
        yield* extend(at(2), at(4));
        assert.deepStrictEqual(yield* state(), after);
      }),
  );

  it.effect("preserves consumed allowance when overlapping evidence extends coverage", () =>
    Effect.gen(function* () {
      const { db, assignmentId, extend, state } = yield* seed();
      const assigned = (yield* state()).assignments[0]!;
      const feature = yield* db.insert(app.synza_features, {
        featureId: "requests",
        kind: "metered",
        recordedAt: at(1),
        updatedAt: at(1),
      });
      const inclusion = yield* db.insert(app.synza_product_features, {
        planVersionId: assigned.planVersionId,
        featureId: feature.id,
        limit: 10n,
        resetInterval: "month",
        replacementPolicy: "fresh",
        recordedAt: at(1),
        updatedAt: at(1),
      });
      const entitlement = yield* db.insert(app.synza_entitlements, {
        customerId: assigned.customerId,
        subscriptionId: assignmentId,
        productFeatureId: inclusion.id,
        featureId: feature.id,
        limit: 10n,
        baseConsumed: 6n,
        anchorAt: at(1),
        periodId: crypto.randomUUID(),
        periodOrdinal: 0n,
        periodGranted: true,
        recordedAt: at(1),
        updatedAt: at(1),
      });
      yield* extend(at(1), at(4));
      const after = yield* state();
      assert.deepStrictEqual(after.assignments[0]!.coverageEndsAt, at(4));
      assert.deepStrictEqual(after.assignments[0]!.effectiveAt, at(1));
      assert.deepStrictEqual(after.entitlements, [entitlement]);
      const allowance = allowanceAt(
        after.entitlements[0]!,
        after.assignments[0]!,
        inclusion,
        at(3),
      );
      assert(allowance?.kind === "metered");
      assert.strictEqual(allowance.remaining, 4n);
    }),
  );

  it.effect.each([
    { name: "gap", startsAt: at(3), endsAt: at(4), verifiedAt: at(3) },
    { name: "empty proof", startsAt: at(2), endsAt: at(2), verifiedAt: at(3) },
    { name: "reversed proof", startsAt: at(2), endsAt: at(1), verifiedAt: at(3) },
    { name: "future verification", startsAt: at(2), endsAt: at(4), verifiedAt: at(4) },
    { name: "invalid proof", startsAt: new Date(NaN), endsAt: at(4), verifiedAt: at(3) },
  ])("rejects $name without changing accepted state", (proof) =>
    Effect.gen(function* () {
      const { extend, state } = yield* seed();
      const before = yield* state();
      const error = yield* Effect.flip(extend(proof.startsAt, proof.endsAt, proof.verifiedAt));
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* state(), before);
    }),
  );

  it.effect.each(["open", "ended", "invalidEnd"] as const)("does not extend %s coverage", (mode) =>
    Effect.gen(function* () {
      const { db, assignmentId, extend, state } = yield* seed();
      yield* db.serializableTransaction((tx) =>
        tx.update(
          app.synza_subscriptions,
          assignmentId,
          mode === "open"
            ? { coverageEndsAt: null }
            : mode === "invalidEnd"
              ? { coverageEndsAt: at(1) }
              : { phase: "ended", endedAt: at(2), endSequence: 2n },
        ),
      );
      const before = yield* state();
      const error = yield* Effect.flip(extend(at(2), at(4)));
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, mode === "invalidEnd" ? "INTERNAL_ERROR" : "CONFLICT");
      assert.deepStrictEqual(yield* state(), before);
    }),
  );
});
