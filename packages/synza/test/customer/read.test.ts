import { assert, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { TestClock } from "effect/testing";

import { plan } from "synza/catalog";

import { retainCatalog } from "#catalog/retention.ts";
import { getCustomer, listCustomers } from "#customer/read.ts";
import { saveCustomer } from "#customer/save.ts";

import { app, database } from "../jazz/memory.ts";
import { free } from "./free.ts";

// @lat: [[customer#Customer summaries]]
it.effect("get and list show the same effective allowance without writing a reset", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const missing = yield* getCustomer(db, app, { id: "org" });
    assert.isNull(missing);
    yield* retainCatalog(db, app, [free], "usd");
    const profile = { id: "org", name: "Acme", metadata: { region: "FR" } };
    yield* saveCustomer(db, app, [free], "usd", profile);
    const [allocation] = yield* db.all(app.synza_entitlement);
    yield* db.serializableTransaction((tx) =>
      tx.update(app.synza_entitlement, allocation.id, { balance: 0n }),
    );
    const exhausted = yield* getCustomer(db, app, { id: "org" });
    assert.deepStrictEqual(exhausted?.entitlements, [
      {
        featureId: "credits",
        kind: "metered",
        limit: 10n,
        remaining: 0n,
        resetInterval: "day",
        resetAt: new Date(86400000),
      },
    ]);
    yield* TestClock.adjust("3 days");
    const customer = yield* getCustomer(db, app, { id: "org" });
    assert.deepStrictEqual(customer, {
      ...profile,
      subscriptions: [
        {
          planId: "free",
          phase: "assigned",
          billingStatus: null,
          interval: null,
          intervalCount: null,
          scheduledFor: null,
          currentPeriodStart: null,
          currentPeriodEnd: null,
          cancellationScheduledFor: null,
        },
      ],
      entitlements: [
        {
          featureId: "credits",
          kind: "metered",
          limit: 10n,
          remaining: 10n,
          resetInterval: "day",
          resetAt: new Date(4 * 86400000),
        },
      ],
    });
    const page = yield* listCustomers(db, app);
    assert.deepStrictEqual(page, {
      data: [customer],
      total: 1,
      hasMore: false,
      limit: 50,
      offset: 0,
    });
    const rows = yield* db.all(app.synza_entitlement);
    assert.deepStrictEqual(rows, [{ ...allocation, balance: 0n }]);
  }),
);

// @lat: [[customer#List Customers]]
it.effect("filters on current assignments before counting and paging by public ID", () =>
  Effect.gen(function* () {
    const db = yield* database;
    yield* retainCatalog(db, app, [free], "usd");
    for (const id of ["z", "a", "m", "b"])
      yield* saveCustomer(db, app, id === "b" ? [] : [free], "usd", { id });
    const page = yield* listCustomers(db, app, { planIds: ["free", "other"], limit: 1, offset: 1 });
    assert.deepStrictEqual(
      page.data.map((row) => row.id),
      ["m"],
    );
    assert.strictEqual(page.total, 3);
    assert.isTrue(page.hasMore);
    const end = yield* listCustomers(db, app, { planIds: [], offset: 10 });
    assert.deepStrictEqual(end, { data: [], total: 4, hasMore: false, limit: 50, offset: 10 });
    for (const invalid of [
      { limit: 0 },
      { limit: 1.5 },
      { offset: -1 },
      { offset: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const error = yield* Effect.flip(listCustomers(db, app, invalid));
      assert.strictEqual(error._tag, "InvalidCustomerInput");
    }
  }),
);

// @lat: [[customer#Customer summaries]]
it.effect("keeps an ineligible assignment, separates scheduled terms and hides pending work", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const paid = plan({ id: "pro", group: "base", prices: [{ amount: 2, interval: "month" }] });
    const retained = yield* retainCatalog(
      db,
      app,
      [paid, free, { ...paid, id: "extra", group: "extra" }],
      "usd",
    );
    const [source, future, pending] = retained.map(Result.getOrThrow);
    const {
      customer: { id: customerId },
    } = yield* saveCustomer(db, app, [], "usd", { id: "org" });
    const cutoff = new Date(3600000);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const assignment = yield* tx.insert(app.synza_subscription, {
          customerId,
          phase: "accepted",
          eligibility: "ineligible",
          activatedAt: new Date(0),
          accessEndsAt: cutoff,
          planVersionId: source.planVersionId,
          billingInterval: "month",
          billingIntervalCount: 1,
        });
        yield* tx.insert(app.synza_subscription, {
          customerId,
          phase: "scheduled",
          sourceAssignmentId: assignment.id,
          planVersionId: future.planVersionId,
          boundaryAt: cutoff,
        });
        yield* tx.insert(app.synza_subscription, {
          customerId,
          phase: "pending",
          planVersionId: pending.planVersionId,
          billingInterval: "month",
          billingIntervalCount: 1,
        });
      }),
    );
    const page = yield* listCustomers(db, app, { planIds: ["pro"] });
    assert.strictEqual(page.total, 1);
    const subscriptions = [...page.data[0].subscriptions];
    assert.sameDeepMembers(subscriptions, [
      {
        planId: "pro",
        phase: "assigned",
        billingStatus: null,
        interval: "month",
        intervalCount: 1,
        scheduledFor: null,
        currentPeriodStart: null,
        currentPeriodEnd: null,
        cancellationScheduledFor: cutoff,
      },
      {
        planId: "free",
        phase: "scheduled",
        billingStatus: null,
        interval: null,
        intervalCount: null,
        scheduledFor: cutoff,
        currentPeriodStart: null,
        currentPeriodEnd: null,
        cancellationScheduledFor: null,
      },
    ]);
    assert.isEmpty(page.data[0].entitlements);
    const futureOnly = yield* listCustomers(db, app, { planIds: ["free"] });
    assert.strictEqual(futureOnly.total, 0);
  }),
);
