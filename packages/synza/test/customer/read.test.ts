import { assert, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { TestClock } from "effect/testing";

import { plan } from "synza/catalog";

import { retainCatalog } from "#catalog/retention.ts";
import { prepareCatalog } from "#catalog/versions.ts";
import { getCustomer, listCustomers } from "#customer/read.ts";

import { app, database } from "../jazz/memory.ts";
import { free } from "./free.ts";
import { saveCustomer, seedAllocation } from "./save.ts";

// @lat: [[customer#Customer summaries]]
it.effect("get and list show the same effective allowance without writing a reset", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const missing = yield* getCustomer(db, app, { id: "org" });
    assert.isNull(missing);
    yield* retainCatalog(db, app, prepareCatalog([free], "usd"));
    const profile = { id: "org", name: "Acme", metadata: { region: "FR" } };
    const saved = yield* saveCustomer(db, app, profile);
    yield* seedAllocation(db, app, saved.id, free.id);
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
    yield* retainCatalog(db, app, prepareCatalog([free], "usd"));
    for (const id of ["z", "a", "m", "b"]) {
      const customer = yield* saveCustomer(db, app, { id });
      if (id !== "b") yield* seedAllocation(db, app, customer.id, free.id);
    }
    const page = yield* listCustomers(db, app, { planIds: ["free", "other"], limit: 1, offset: 1 });
    assert.deepStrictEqual(
      page.data.map((row) => row.id),
      ["m"],
    );
    assert.strictEqual(page.total, 3);
    assert.isTrue(page.hasMore);
    const [org] = yield* db.all(app.synza_customer.where({ customerId: "m" }));
    const [grant] = yield* db.all(app.synza_entitlement.where({ customerId: org.id }));
    yield* db.serializableTransaction((tx) =>
      tx.update(app.synza_entitlement, grant.id, { balance: 2n }),
    );
    const mixed = yield* listCustomers(db, app, { offset: 1, limit: 3 });
    const daily = {
      featureId: "credits",
      kind: "metered",
      limit: 10n,
      resetInterval: "day",
      resetAt: new Date(86400000),
    } as const;
    assert.deepStrictEqual(mixed.data, [
      { id: "b", entitlements: [] },
      { id: "m", entitlements: [{ ...daily, remaining: 2n }] },
      { id: "z", entitlements: [{ ...daily, remaining: 10n }] },
    ]);
    assert.isFalse(mixed.hasMore);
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
it.effect("filters on assigned Plans even when ineligible, not scheduled or pending Plans", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const paid = plan({ id: "pro", group: "base", prices: [{ amount: 2, interval: "month" }] });
    const retained = yield* retainCatalog(
      db,
      app,
      prepareCatalog([paid, free, { ...paid, id: "extra", group: "extra" }], "usd"),
    );
    const [source, future, pending] = retained.map(Result.getOrThrow);
    const { id: customerId } = yield* saveCustomer(db, app, { id: "org" });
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
    assert.isEmpty(page.data[0].entitlements);
    for (const planIds of [["free", "extra"], ["unknown"]]) {
      const empty = yield* listCustomers(db, app, { planIds, limit: 3, offset: 1 });
      assert.deepStrictEqual(empty, { data: [], total: 0, hasMore: false, limit: 3, offset: 1 });
    }
  }),
);
