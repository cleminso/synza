import { assert, it } from "@effect/vitest";
import { Effect, Result } from "effect";

import { feature, plan } from "synza/catalog";

import { retainCatalog } from "#catalog/retention.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import { activateFree } from "#subscription/activation.ts";

import { app, database } from "../jazz/memory.ts";

const access = feature({ id: "access", kind: "boolean" });
const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const requests = feature({ id: "requests", kind: "metered", unit: "request" });
const seats = feature({ id: "seats", kind: "metered", unit: "seat" });
const free = plan({
  id: "free",
  includes: [
    access(),
    credits({ limit: 10, reset: "month" }),
    requests({ limit: 20, reset: "day" }),
    seats({ limit: 3, reset: "week" }),
  ],
});
const annual = plan({ id: "annual", includes: [credits({ limit: 120, reset: "year" })] });

const fixture = Effect.gen(function* () {
  const db = yield* database;
  const versions = yield* retainCatalog(db, app, [free, annual], "usd");
  const [monthly, yearly] = versions.map(Result.getOrThrow);
  const customer = yield* billingTransaction(db, (tx) =>
    tx.insert(app.synza_customer, { customerId: "alice" }),
  );
  return { db, customerId: customer.id, monthly, yearly };
});

// @lat: [[allowance#Stored period marker]]
it.effect("allocates only the selected Free terms and anchors resets to activation", () =>
  Effect.gen(function* () {
    const { db, customerId, monthly } = yield* fixture;
    const { planVersionId } = monthly;
    const activatedAt = new Date("2024-01-31T23:45:12.345Z");
    const assignment = yield* billingTransaction(db, (tx) =>
      activateFree(tx, app, { _tag: "Start", customerId }, planVersionId, activatedAt),
    );
    const assignments = yield* db.all(app.synza_subscription);
    assert.deepStrictEqual(assignments, [assignment]);
    assert.deepInclude(assignment, {
      customerId,
      planVersionId,
      phase: "accepted",
      eligibility: "eligible",
      activatedAt,
      billingInterval: null,
      billingIntervalCount: null,
    });
    const subscriptionId = assignment.id;
    const [flag, credit, request, seat] = yield* db.all(app.synza_feature.orderBy("featureId"));
    const allocations = yield* db.all(app.synza_entitlement);
    assert.lengthOf(allocations, 4);
    for (const allocation of allocations) {
      assert.deepInclude(allocation, { customerId, subscriptionId, purchaseId: null });
    }
    const allocationFor = (featureId: string) =>
      allocations.find((row) => row.featureId === featureId);
    assert.deepInclude(allocationFor(flag.id), { limit: null, balance: null, nextResetAt: null });
    assert.deepInclude(allocationFor(credit.id), {
      limit: 10n,
      balance: 10n,
      nextResetAt: new Date("2024-02-29T23:45:12.345Z"),
    });
    assert.deepInclude(allocationFor(request.id), {
      limit: 20n,
      balance: 20n,
      nextResetAt: new Date("2024-02-01T23:45:12.345Z"),
    });
    assert.deepInclude(allocationFor(seat.id), {
      limit: 3n,
      balance: 3n,
      nextResetAt: new Date("2024-02-07T23:45:12.345Z"),
    });
    const activity = yield* db.all(
      app.synza_activity_log.where({ kind: "subscription.activated" }),
    );
    assert.lengthOf(activity, 1);
    assert.deepInclude(activity[0], {
      customerId,
      subscriptionId,
      planVersionId,
      effectiveAt: activatedAt,
      details: {},
    });
    assert.instanceOf(activity[0].recordedAt, Date);
  }),
);

// @lat: [[entitlement#Reset recurring allowances]]
it.effect("clamps the first yearly reset from leap day without changing the anchor", () =>
  Effect.gen(function* () {
    const { db, customerId, yearly } = yield* fixture;
    const activatedAt = new Date("2024-02-29T03:04:05.678Z");
    yield* billingTransaction(db, (tx) =>
      activateFree(tx, app, { _tag: "Start", customerId }, yearly.planVersionId, activatedAt),
    );
    const [assignment] = yield* db.all(app.synza_subscription);
    assert.deepStrictEqual(assignment.activatedAt, new Date("2024-02-29T03:04:05.678Z"));
    const allocations = yield* db.all(app.synza_entitlement);
    assert.lengthOf(allocations, 1);
    assert.deepInclude(allocations[0], {
      balance: 120n,
      nextResetAt: new Date("2025-02-28T03:04:05.678Z"),
    });
  }),
);
