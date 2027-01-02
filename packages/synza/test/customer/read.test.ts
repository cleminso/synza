import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { JazzDb } from "jazz-tools/effect";

import { plan } from "synza";

import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";
import { getCustomer, listCustomers } from "#customer/read.ts";

import { app, database } from "../jazz/memory.ts";
import { free } from "./free.ts";
import { customerReadContext, saveCustomer } from "./save.ts";

const assigned = {
  planId: "free",
  phase: "assigned" as const,
  billingStatus: null,
  scheduledFor: null,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  interval: null,
  intervalCount: null,
  cancellationScheduledFor: null,
};

// @lat: [[customer#Customer summaries]]
it.effect("never reports a partial applied billing cycle on Get or List", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const paid = plan({ id: "pro", prices: [{ amount: 2, interval: "month" }] });
    const catalog = prepareCatalog([paid], "usd");
    const { planVersionId } = yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    const { id: synzaCustomerId } = yield* saveCustomer(db, app, { id: "org" });
    const row = yield* db.serializableTransaction((tx) =>
      tx.insert(app.synza_subscription, {
        synzaCustomerId,
        planVersionId,
        phase: "accepted",
        activatedAt: new Date(0),
        eligibility: "eligible",
        billingInterval: "month",
      }),
    );
    const ctx = customerReadContext(db, app);
    assert.strictEqual(
      (yield* Effect.flip(getCustomer(ctx, { id: "org" })))._tag,
      "InvalidSubscription",
    );
    assert.strictEqual((yield* Effect.flip(listCustomers(ctx)))._tag, "InvalidSubscription");
    assert.deepStrictEqual(yield* db.all(app.synza_subscription), [row]);
  }),
);

// @lat: [[customer#Customer summaries]]
it.effect("get and list show the same effective allowance without writing a reset", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const missing = yield* getCustomer(customerReadContext(db, app), { id: "org" });
    assert.isNull(missing);
    const catalog = prepareCatalog([free], "usd");
    yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    const profile = { id: "org", name: "Acme", metadata: { region: "FR" } };
    yield* saveCustomer(db, app, profile, catalog);
    const [allocation] = yield* db.all(app.synza_entitlement);
    yield* db.serializableTransaction((tx) =>
      tx.update(app.synza_entitlement, allocation.id, { balance: 0n }),
    );
    const exhausted = yield* getCustomer(customerReadContext(db, app), { id: "org" });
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
    const customer = yield* getCustomer(customerReadContext(db, app), { id: "org" });
    assert.deepStrictEqual(customer, {
      ...profile,
      subscriptions: [assigned],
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
    const page = yield* listCustomers(customerReadContext(db, app));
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
it.effect("counts past a batch boundary without loading the full Customer list", () =>
  Effect.gen(function* () {
    const db = yield* database;
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        for (let i = 0; i < 513; i++)
          yield* tx.insert(app.synza_customer, { customerId: String(i).padStart(3, "0") });
      }),
    );
    let largest = 0;
    const observed: JazzDb = {
      ...db,
      serializableTransaction: (body) =>
        db.serializableTransaction((tx) =>
          body({
            ...tx,
            all: (query, options) =>
              Effect.map(tx.all(query, options), (rows) => {
                largest = Math.max(largest, rows.length);
                return rows;
              }),
          }),
        ),
    };
    const page = yield* listCustomers(customerReadContext(observed, app), {
      limit: 2,
      offset: 511,
    });
    assert.strictEqual(page.total, 513);
    assert.deepStrictEqual(
      page.data.map((row) => row.id),
      ["511", "512"],
    );
    assert.isFalse(page.hasMore);
    assert.isAtMost(largest, 256);
  }),
);

// @lat: [[customer#List Customers]]
it.effect("filters on current assignments before counting and paging by public ID", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const catalog = prepareCatalog([free], "usd");
    yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    for (const id of ["z", "a", "m", "b"]) {
      yield* saveCustomer(db, app, { id }, id === "b" ? prepareCatalog([], "usd") : catalog);
    }
    const page = yield* listCustomers(customerReadContext(db, app), {
      planIds: ["free", "other"],
      limit: 1,
      offset: 1,
    });
    assert.deepStrictEqual(
      page.data.map((row) => row.id),
      ["m"],
    );
    assert.strictEqual(page.total, 3);
    assert.isTrue(page.hasMore);
    const [org] = yield* db.all(app.synza_customer.where({ customerId: "m" }));
    const [grant] = yield* db.all(app.synza_entitlement.where({ synzaCustomerId: org.id }));
    yield* db.serializableTransaction((tx) =>
      tx.update(app.synza_entitlement, grant.id, { balance: 2n }),
    );
    const mixed = yield* listCustomers(customerReadContext(db, app), { offset: 1, limit: 3 });
    const daily = {
      featureId: "credits",
      kind: "metered",
      limit: 10n,
      resetInterval: "day",
      resetAt: new Date(86400000),
    } as const;
    assert.deepStrictEqual(mixed.data, [
      { id: "b", subscriptions: [], entitlements: [] },
      { id: "m", subscriptions: [assigned], entitlements: [{ ...daily, remaining: 2n }] },
      { id: "z", subscriptions: [assigned], entitlements: [{ ...daily, remaining: 10n }] },
    ]);
    assert.isFalse(mixed.hasMore);
    const end = yield* listCustomers(customerReadContext(db, app), { planIds: [], offset: 10 });
    assert.deepStrictEqual(end, { data: [], total: 4, hasMore: false, limit: 50, offset: 10 });
    for (const invalid of [
      { limit: 0 },
      { limit: 1.5 },
      { offset: -1 },
      { offset: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const error = yield* Effect.flip(listCustomers(customerReadContext(db, app), invalid));
      assert.strictEqual(error._tag, "InvalidCustomerInput");
    }
  }),
);

// @lat: [[customer#Customer summaries]]
it.effect("filters on assigned Plans even when ineligible, not scheduled or pending Plans", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const paid = plan({ id: "pro", group: "base", prices: [{ amount: 2, interval: "month" }] });
    const catalog = prepareCatalog([paid, free, { ...paid, id: "extra", group: "extra" }], "usd");
    const [source, future, pending] = yield* Effect.forEach(catalog.entries, (entry) =>
      acceptVersion(db, app, entry, catalog.currency),
    );
    const { id: synzaCustomerId } = yield* saveCustomer(db, app, { id: "org" });
    const cutoff = new Date(3600000);
    yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const assignment = yield* tx.insert(app.synza_subscription, {
          synzaCustomerId,
          phase: "accepted",
          eligibility: "ineligible",
          activatedAt: new Date(0),
          accessEndsAt: cutoff,
          planVersionId: source.planVersionId,
          billingInterval: "month",
          billingIntervalCount: 1,
        });
        yield* tx.insert(app.synza_subscription, {
          synzaCustomerId,
          phase: "scheduled",
          sourceAssignmentId: assignment.id,
          planVersionId: future.planVersionId,
          boundaryAt: cutoff,
        });
        yield* tx.insert(app.synza_subscription, {
          synzaCustomerId,
          phase: "pending",
          planVersionId: pending.planVersionId,
          billingInterval: "month",
          billingIntervalCount: 1,
        });
      }),
    );
    const page = yield* listCustomers(customerReadContext(db, app), { planIds: ["pro"] });
    assert.strictEqual(page.total, 1);
    assert.isEmpty(page.data[0].entitlements);
    assert.sameDeepMembers(
      [...page.data[0].subscriptions],
      [
        {
          ...assigned,
          planId: "pro",
          interval: "month",
          intervalCount: 1,
          cancellationScheduledFor: cutoff,
        },
        { ...assigned, phase: "scheduled", scheduledFor: cutoff },
      ],
    );
    for (const planIds of [["free", "extra"], ["unknown"]]) {
      const empty = yield* listCustomers(customerReadContext(db, app), {
        planIds,
        limit: 3,
        offset: 1,
      });
      assert.deepStrictEqual(empty, { data: [], total: 0, hasMore: false, limit: 3, offset: 1 });
    }
  }),
);
