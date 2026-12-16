import { assert, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { TestClock } from "effect/testing";
import { JazzError } from "jazz-tools/effect";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";
import type { Plan } from "synza/catalog";

import { retainCatalog } from "#catalog/retention.ts";
import { getCustomer } from "#customer/read.ts";
import { saveCustomer } from "#customer/save.ts";
import { check, report } from "#entitlement/usage.ts";
import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };
import type { SubscriptionProvider } from "#subscription/paidStart.ts";
import { subscribe } from "#subscription/start.ts";

import { free } from "../customer/free.ts";
import { beforeFirstCommit } from "../jazz/beforeFirstCommit.ts";
import { memoryDatabase } from "../jazz/memory.ts";

const database = memoryDatabase({ app, permissions });
const unexpected = (): never => assert.fail("Free Start attempted payment");
const subscription: SubscriptionProvider<never, never> = {
  boundRoute: unexpected,
  prepareRoute: unexpected,
  continuePayment: unexpected,
};
const provider = {
  catalog: { mappings: () => Effect.succeed([]), synchronize: unexpected },
  subscription,
};
function context(db: JazzDb, plans: readonly Plan[]) {
  return { db, tables: app, plans, currency: "usd", destinations: policy, provider } as const;
}

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const basic = { ...free, default: false };
const next = plan({
  id: "next",
  group: "base",
  includes: [credits({ limit: 25, reset: "week" })],
});
const request = { customerId: "org", planId: basic.id };
const usage = { customerId: "org", featureId: "credits" };
const policy = { approvedReturnOrigins: ["https://app.example"], returnUrlBase: undefined };
const fixture = Effect.gen(function* () {
  const db = yield* database;
  const [version] = yield* retainCatalog(db, app, [basic], "usd");
  const { customer } = yield* saveCustomer(db, app, [basic], "usd", { id: "org" });
  return { db, customer, planVersionId: Result.getOrThrow(version).planVersionId };
});

const state = Effect.fnUntraced(function* (db: JazzDb) {
  const assignments = yield* db.all(app.synza_subscription);
  const grants = yield* db.all(app.synza_entitlement);
  const records = yield* db.all(app.synza_activity_log);
  const activity = records.filter((row) => row.kind.startsWith("subscription."));
  return { assignments, grants, activity };
});

// @lat: [[subscription#Select the current Plan]]
it.effect(
  "starts the matching non-default version and keeps its consumed grant across catalog changes",
  () =>
    Effect.gen(function* () {
      const { db, customer, planVersionId } = yield* fixture;
      const moved = { ...basic, group: "other", includes: [] };
      yield* retainCatalog(db, app, [moved], "usd");
      const accepted = yield* subscribe(context(db, [basic]), {
        ...request,
        forceCheckout: false,
        timing: "periodEnd",
        successUrl: "https://app.example/ok",
      });
      assert.deepStrictEqual(accepted, { status: "accepted", paymentUrl: null });
      const summary = yield* getCustomer(db, app, { id: "org" });
      assert.deepStrictEqual(
        summary?.subscriptions.map((row) => row.planId),
        [basic.id],
      );
      const spent = yield* report(db, app, [], { ...usage, amount: 4 });
      assert.deepStrictEqual(spent, { success: true, consumed: 4n });
      const before = yield* state(db);
      assert.lengthOf(before.assignments, 1);
      const [assignment] = before.assignments;
      assert.deepInclude(assignment, { customerId: customer.id, planVersionId, phase: "accepted" });
      assert.lengthOf(before.activity, 1);
      assert.deepInclude(before.activity[0], {
        kind: "subscription.activated",
        subscriptionId: assignment.id,
        planVersionId,
      });
      yield* TestClock.adjust("1 hour");
      for (const plans of [[moved], []]) {
        const repeated = yield* subscribe(context(db, plans), request);
        assert.deepStrictEqual(repeated, accepted);
      }
      const after = yield* state(db);
      assert.deepStrictEqual(after, before);
      const access = yield* check(db, app, [], usage);
      assert.deepStrictEqual(access, { allowed: true, balance: { remaining: 6n } });
    }),
);

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
it.effect("rejects paid inputs and unapproved navigation on Start and no-op", () =>
  Effect.gen(function* () {
    const { db } = yield* fixture;
    for (const current of [false, true]) {
      if (current) yield* subscribe(context(db, [basic]), request);
      const before = yield* state(db);
      for (const input of [
        { interval: "month" },
        { intervalCount: 1 },
        { forceCheckout: true },
        { cancelUrl: "https://other.example" },
      ]) {
        const error = yield* Effect.flip(subscribe(context(db, [basic]), { ...request, ...input }));
        assert.strictEqual(
          error._tag,
          "cancelUrl" in input ? "ReturnOriginDenied" : "InvalidFreeSelection",
        );
      }
      const after = yield* state(db);
      assert.deepStrictEqual(after, before);
    }
  }),
);

// @lat: [[catalog#Publish and update Plans#Purchase selection]]
it.effect("requires an existing Customer and a matching ready Free offer", () =>
  Effect.gen(function* () {
    const { db } = yield* fixture;
    const missing = yield* Effect.flip(
      subscribe(context(db, [basic]), { ...request, customerId: "missing" }),
    );
    assert.strictEqual(missing._tag, "MissingCustomer");
    const paid = plan({ id: basic.id, prices: [{ amount: 5, interval: "month" }] });
    yield* retainCatalog(db, app, [paid], "usd");
    for (const plans of [[], [paid], [{ ...basic, includes: [] }]]) {
      const error = yield* Effect.flip(subscribe(context(db, plans), request));
      assert.strictEqual(error._tag, "UnavailablePlan");
    }
    const after = yield* state(db);
    assert.deepStrictEqual(after, { assignments: [], grants: [], activity: [] });
  }),
);

// @lat: [[subscription#New subscriptions#Plan selection]]
it.effect("does not start over a current source, pending payment or selected Free fallback", () =>
  Effect.gen(function* () {
    const { db, customer, planVersionId } = yield* fixture;
    const paid = plan({ id: "paid", group: "base", prices: [{ amount: 5, interval: "month" }] });
    const [version] = yield* retainCatalog(db, app, [paid], "usd");
    const source = yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_subscription, {
        customerId: customer.id,
        planVersionId: Result.getOrThrow(version).planVersionId,
        billingInterval: "month",
        billingIntervalCount: 1,
        phase: "pending",
      }),
    );
    const blocked = Effect.gen(function* () {
      const before = yield* state(db);
      const error = yield* Effect.flip(subscribe(context(db, [basic]), request));
      assert.strictEqual(error._tag, "StartConflict");
      const after = yield* state(db);
      assert.deepStrictEqual(after, before);
    });
    yield* blocked;
    yield* db.serializableTransaction((tx) =>
      tx.update(app.synza_subscription, source.id, {
        phase: "accepted",
        activatedAt: new Date(0),
        eligibility: "ineligible",
      }),
    );
    yield* blocked;
    const boundaryAt = new Date(3600000);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        yield* tx.update(app.synza_subscription, source.id, { accessEndsAt: boundaryAt });
        yield* tx.insert(app.synza_subscription, {
          customerId: customer.id,
          planVersionId,
          sourceAssignmentId: source.id,
          timing: "periodEnd",
          boundaryAt,
          phase: "scheduled",
        });
      }),
    );
    yield* blocked;
    const moved = { ...basic, group: "other" };
    yield* retainCatalog(db, app, [moved], "usd");
    const fallback = yield* Effect.flip(subscribe(context(db, [moved]), request));
    assert.strictEqual(fallback._tag, "StartConflict");
  }),
);

// @lat: [[subscription#Subscription command decisions]]
it.effect("does not treat a Free source awaiting paid Start as an idle assignment", () =>
  Effect.gen(function* () {
    const { db, customer } = yield* fixture;
    yield* subscribe(context(db, [basic]), request);
    const [source] = yield* db.all(app.synza_subscription);
    const paid = plan({ id: "paid", group: "base", prices: [{ amount: 5, interval: "month" }] });
    const [version] = yield* retainCatalog(db, app, [paid, next], "usd");
    yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_subscription, {
        customerId: customer.id,
        planVersionId: Result.getOrThrow(version).planVersionId,
        sourceAssignmentId: source.id,
        billingInterval: "month",
        billingIntervalCount: 1,
        phase: "pending",
      }),
    );
    const before = yield* state(db);
    for (const planId of [basic.id, next.id]) {
      const error = yield* Effect.flip(subscribe(context(db, [next]), { ...request, planId }));
      assert.strictEqual(error._tag, "StartConflict");
    }
    const after = yield* state(db);
    assert.deepStrictEqual(after, before);
  }),
);

// @lat: [[catalog#Group Plans]]
it.effect("ignores closed and ended history and keeps independent ungrouped Plans", () =>
  Effect.gen(function* () {
    const { db, customer, planVersionId } = yield* fixture;
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        yield* tx.insert(app.synza_subscription, {
          customerId: customer.id,
          planVersionId,
          phase: "closed",
        });
        yield* tx.insert(app.synza_subscription, {
          customerId: customer.id,
          planVersionId,
          phase: "accepted",
          activatedAt: new Date(0),
          endedAt: new Date(1),
        });
      }),
    );
    yield* TestClock.adjust("1 hour");
    const plans = [basic, plan({ id: "a" }), plan({ id: "b" })];
    yield* retainCatalog(db, app, plans, "usd");
    for (const { id } of plans) yield* subscribe(context(db, plans), { ...request, planId: id });
    const summary = yield* getCustomer(db, app, { id: "org" });
    assert.deepStrictEqual(summary?.subscriptions.map((row) => row.planId).sort(), [
      "a",
      "b",
      basic.id,
    ]);
  }),
);

// @lat: [[subscription#Change a Plan#Replacement allowances]]
it.effect("replaces A → B → A with Fresh grants anchored to each activation", () =>
  Effect.gen(function* () {
    const { db, customer, planVersionId } = yield* fixture;
    const extra = plan({
      id: "extra",
      group: "extra",
      includes: [credits({ limit: 2, reset: "month" })],
    });
    const [retained] = yield* retainCatalog(db, app, [next, extra], "usd");
    const nextVersionId = Result.getOrThrow(retained).planVersionId;
    yield* subscribe(context(db, [basic]), request);
    yield* subscribe(context(db, [extra]), { ...request, planId: extra.id });
    const spent = yield* report(db, app, [], { ...usage, amount: 4 });
    assert.deepStrictEqual(spent, { success: true, consumed: 4n });
    const before = yield* state(db);
    const source = before.assignments.find((row) => row.planVersionId === planVersionId);
    assert.isDefined(source);
    const unrelated = before.assignments.find((row) => row.id !== source.id);
    assert.isDefined(unrelated);
    assert.strictEqual(before.grants.find((row) => row.subscriptionId === source.id)?.balance, 6n);
    // @lat: [[catalog#Group Plans]]
    const moved = { ...basic, group: extra.group };
    const [published] = yield* retainCatalog(db, app, [moved], "usd");
    assert.notStrictEqual(Result.getOrThrow(published).planVersionId, planVersionId);
    const hour = 3600000;
    yield* TestClock.adjust("1 hour");
    const changed = yield* subscribe(context(db, [moved, next, extra]), {
      ...request,
      planId: next.id,
    });
    assert.deepStrictEqual(changed, { status: "accepted", paymentUrl: null });
    const middle = yield* state(db);
    const target = middle.assignments.find((row) => row.planVersionId === nextVersionId);
    assert.isDefined(target);
    assert.deepInclude(target, { activatedAt: new Date(hour), sourceAssignmentId: source.id });
    assert.deepInclude(middle.assignments, { ...source, endedAt: new Date(hour) });
    assert.deepInclude(middle.assignments, unrelated);
    assert.lengthOf(middle.grants, 3);
    for (const grant of before.grants) assert.deepInclude(middle.grants, grant);
    assert.deepInclude(
      middle.grants.find((row) => row.subscriptionId === target.id),
      {
        balance: 25n,
        limit: 25n,
        nextResetAt: new Date(hour + 7 * 24 * hour),
      },
    );
    const access = yield* check(db, app, [], usage);
    assert.deepStrictEqual(access, { allowed: true, balance: { remaining: 27n } });

    yield* TestClock.adjust("1 hour");
    const back = yield* subscribe(context(db, [basic]), request);
    assert.deepStrictEqual(back, { status: "accepted", paymentUrl: null });
    const after = yield* state(db);
    assert.deepInclude(after.assignments, unrelated);
    assert.lengthOf(after.grants, 4);
    for (const grant of middle.grants) assert.deepInclude(after.grants, grant);
    const returned = after.assignments.find(
      (row) => row.planVersionId === planVersionId && !row.endedAt,
    );
    assert.isDefined(returned);
    assert.notStrictEqual(returned.id, source.id);
    assert.deepInclude(returned, {
      activatedAt: new Date(2 * hour),
      sourceAssignmentId: target.id,
    });
    assert.deepInclude(after.assignments, { ...target, endedAt: new Date(2 * hour) });
    assert.deepInclude(
      after.grants.find((row) => row.subscriptionId === returned.id),
      {
        balance: 10n,
        limit: 10n,
        nextResetAt: new Date(2 * hour + 24 * hour),
      },
    );
    const restored = yield* check(db, app, [], usage);
    assert.deepStrictEqual(restored, { allowed: true, balance: { remaining: 12n } });

    // @lat: [[activity#Activity kinds]]
    assert.lengthOf(middle.activity, before.activity.length + 1);
    for (const record of before.activity) assert.deepInclude(middle.activity, record);
    for (const record of middle.activity) assert.deepInclude(after.activity, record);
    assert.lengthOf(after.activity, before.activity.length + 2);
    for (const [from, to] of [
      [source, target],
      [target, returned],
    ]) {
      assert.deepInclude(
        after.activity.find((row) => row.subscriptionId === to.id),
        {
          kind: "subscription.replaced",
          customerId: customer.id,
          subscriptionId: to.id,
          planVersionId: to.planVersionId,
          effectiveAt: to.activatedAt,
          details: { sourceAssignmentId: from.id, sourcePlanVersionId: from.planVersionId },
        },
      );
    }
  }),
);

// @lat: [[subscription#New subscriptions#Activation]]
it.effect.each([false, true])(
  "preserves a competing selection and deduction (replacement=%s)",
  (replacement) =>
    Effect.gen(function* () {
      const { db } = yield* fixture;
      if (replacement) {
        yield* retainCatalog(db, app, [next], "usd");
        yield* subscribe(context(db, [next]), { ...request, planId: next.id });
      }
      let committed: Effect.Success<ReturnType<typeof state>> | undefined;
      const compete = Effect.gen(function* () {
        const first = yield* subscribe(context(db, [basic]), request);
        assert.deepStrictEqual(first, { status: "accepted", paymentUrl: null });
        const spent = yield* report(db, app, [], { ...usage, amount: 3 });
        assert.deepStrictEqual(spent, { success: true, consumed: 3n });
        committed = yield* state(db);
      });
      const notified: string[] = [];
      const result = yield* subscribe(
        {
          ...context(beforeFirstCommit(db, compete), [basic]),
          notify: (id) =>
            Effect.sync(() => {
              notified.push(id);
            }),
        },
        request,
      );
      assert.deepStrictEqual(result, { status: "accepted", paymentUrl: null });
      assert.isEmpty(notified);
      const after = yield* state(db);
      assert.deepStrictEqual(after, committed);
      const { assignments, grants, activity } = after;
      const count = replacement ? 2 : 1;
      assert.lengthOf(assignments, count);
      assert.lengthOf(activity, count);
      assert.lengthOf(grants, count);
      const current = assignments.find((row) => !row.endedAt);
      assert.strictEqual(grants.find((row) => row.subscriptionId === current?.id)?.balance, 7n);
    }),
);

// @lat: [[subscription#New subscriptions#Plan selection]]
it.effect("replaces the current Group assignment after a competing change", () =>
  Effect.gen(function* () {
    const { db, customer } = yield* fixture;
    const third = plan({ id: "third", group: "base" });
    const [second, last] = yield* retainCatalog(db, app, [next, third], "usd");
    yield* subscribe(context(db, [basic]), request);
    const compete = Effect.gen(function* () {
      const first = yield* subscribe(context(db, [next]), {
        ...request,
        planId: next.id,
      });
      assert.deepStrictEqual(first, { status: "accepted", paymentUrl: null });
    });
    const notified: string[] = [];
    const result = yield* subscribe(
      {
        ...context(beforeFirstCommit(db, compete), [third]),
        notify: (id) =>
          Effect.sync(() => {
            notified.push(id);
          }),
      },
      {
        ...request,
        planId: third.id,
      },
    );
    assert.deepStrictEqual(result, { status: "accepted", paymentUrl: null });
    const { assignments, activity } = yield* state(db);
    assert.deepStrictEqual(notified, [customer.id]);
    const secondVersionId = Result.getOrThrow(second).planVersionId;
    const middle = assignments.find((row) => row.planVersionId === secondVersionId);
    assert.isDefined(middle);
    const current = assignments.filter((row) => !row.endedAt);
    assert.lengthOf(current, 1);
    assert.deepInclude(current[0], {
      planVersionId: Result.getOrThrow(last).planVersionId,
      sourceAssignmentId: middle.id,
    });
    assert.lengthOf(
      activity.filter((row) => row.kind === "subscription.replaced"),
      2,
    );
  }),
);

// @lat: [[customer#Delete a Customer]]
it.effect("never retries against a different native Customer", () =>
  Effect.gen(function* () {
    const { db, customer } = yield* fixture;
    const replace = Effect.gen(function* () {
      yield* db.serializableTransaction((tx) => tx.delete(app.synza_customer, customer.id));
      yield* saveCustomer(db, app, [], "usd", { id: "org" });
    });
    const error = yield* Effect.flip(
      subscribe(context(beforeFirstCommit(db, replace), [basic]), request),
    );
    assert.strictEqual(error._tag, "ChangedCustomer");
    const after = yield* state(db);
    assert.deepStrictEqual(after, { assignments: [], grants: [], activity: [] });
  }),
);

// @lat: [[storage#Activity acceptance]]
it.effect.each([false, true])(
  "rolls back assignments and grants when activity insertion fails (replacement=%s)",
  (replacement) =>
    Effect.gen(function* () {
      const { db } = yield* fixture;
      if (replacement) {
        yield* retainCatalog(db, app, [next], "usd");
        yield* subscribe(context(db, [next]), { ...request, planId: next.id });
      }
      const before = yield* state(db);
      const rejection = new JazzError({ operation: "insert", cause: "write failed" });
      const failing: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              insert: (table, data, options) =>
                table._table === app.synza_activity_log._table
                  ? Effect.fail(rejection)
                  : tx.insert(table, data, options),
            }),
          ),
      };
      const failure = yield* Effect.flip(subscribe(context(failing, [basic]), request));
      assert.strictEqual(failure, rejection);
      const after = yield* state(db);
      assert.deepStrictEqual(after, before);
    }),
);
