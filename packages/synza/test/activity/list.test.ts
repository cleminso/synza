import { assert, expectTypeOf, it } from "@effect/vitest";
import { Effect } from "effect";

import type { Activity, ActivityInput, ActivityKind, ActivityScope, BillingEvent } from "synza";
import { plan } from "synza/catalog";
import type { Activity as EffectActivity } from "synza/effect";

import { listActivity } from "#activity/read.ts";
import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";

import { saveCustomer } from "../customer/save.ts";
import { app, database } from "../jazz/memory.ts";

const all = { scope: "all" } as const satisfies ActivityScope;
const log = app.synza_activity_log;

// @lat: [[activity#Activity inspection]]
it.effect("preserves Activity bounds and cursors across the Unix epoch", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const ctx = { db, tables: app };
    const recordedAt = new Date(0);
    const row = yield* db.insert(log, { recordedAt, kind: "customer.created", details: {} });
    const before = new Date(-1);
    const page = yield* listActivity(ctx, { ...all, recordedFrom: before });
    assert.deepStrictEqual(
      page.data.map((item) => item.payload.occurrenceId),
      [row.id],
    );
    const empty = { data: [], nextCursor: null };
    assert.deepStrictEqual(yield* listActivity(ctx, { ...all, recordedBefore: before }), empty);
    assert.deepStrictEqual(
      yield* listActivity(ctx, { ...all, after: { recordedAt: before, occurrenceId: row.id } }),
      empty,
    );
    const other = yield* db.insert(log, { recordedAt, kind: "customer.created", details: {} });
    const [lowerId, higherId] = [row.id, other.id].sort();
    const rest = yield* listActivity(ctx, {
      ...all,
      after: { recordedAt, occurrenceId: higherId },
    });
    assert.deepStrictEqual(
      rest.data.map((item) => item.payload.occurrenceId),
      [lowerId],
    );
  }),
);

// @lat: [[activity#Activity inspection]]
it.effect("continues inside a timestamp tie without repeating newer records", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const ctx = { db, tables: app };
    const owner = yield* saveCustomer(db, app, { id: "a" });
    const recordedAt = new Date(1000);
    const recordedBefore = new Date(2000);
    const entry = { synzaCustomerId: owner.id, recordedAt, kind: "customer.deleted", details: {} };
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((yield* db.insert(log, entry)).id);
    ids.sort().reverse();
    yield* db.insert(log, { ...entry, recordedAt: recordedBefore });
    yield* db.insert(log, { ...entry, recordedAt: new Date(999) });
    yield* db.insert(log, { ...entry, kind: "customer.created" });
    const other = yield* saveCustomer(db, app, { id: "b" });
    yield* db.insert(log, { ...entry, synzaCustomerId: other.id });
    const filter = {
      customerId: "a",
      kind: "customer.deleted",
      recordedFrom: recordedAt,
      recordedBefore,
      limit: 2,
    } as const;
    const first = yield* listActivity(ctx, filter);
    assert.deepStrictEqual(first.nextCursor, { recordedAt, occurrenceId: ids[1] });
    assert.isNotNull(first.nextCursor);
    const second = yield* listActivity(ctx, { ...filter, after: first.nextCursor });
    assert.isNotNull(second.nextCursor);
    const last = yield* listActivity(ctx, { ...filter, after: second.nextCursor });
    assert.isNull(last.nextCursor);
    assert.deepStrictEqual(
      [...first.data, ...second.data, ...last.data].map((row) => row.payload.occurrenceId),
      ids,
    );
    const recent = yield* listActivity(ctx, { ...all, limit: 1 });
    assert.isNotNull(recent.nextCursor);
    yield* db.insert(log, { ...entry, recordedAt: new Date(3000) });
    const rest = yield* listActivity(ctx, { ...all, after: recent.nextCursor });
    assert.strictEqual(rest.data.length, 10);
    assert.isTrue(rest.data.every((row) => row.payload.recordedAt < recordedBefore));
  }),
);

// @lat: [[activity#Activity records]]
it.effect("reads only retained Purchase facts, including exact legacy quantities", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const { id: synzaCustomerId } = yield* saveCustomer(db, app, { id: "org" });
    const pack = plan({ id: "pack", prices: [{ amount: 5 }], allowQuantity: true });
    const catalog = prepareCatalog([pack], "usd");
    const { planVersionId } = yield* acceptVersion(db, app, catalog.entries[0], "usd");
    const cases = [
      ["9007199254740993", 9007199254740993n],
      [7, 7n],
      [0, null],
      [1.5, null],
      [2 ** 53, null],
      ["1e4", null],
      [null, null],
      ["0", null],
    ] as const;
    const history = [];
    for (const [i, [quantity, expected]] of cases.entries()) {
      const purchaseId = `00000000-0000-4000-8000-00000000000${i}`;
      const row = yield* db.insert(log, {
        kind: "purchase.accepted",
        synzaCustomerId,
        purchaseId,
        planVersionId,
        recordedAt: new Date(100 - i),
        effectiveAt: new Date(10),
        details: { quantity, private: "redacted" },
      });
      history.push({
        name: "purchase.accepted" as const,
        payload: {
          occurrenceId: row.id,
          recordedAt: row.recordedAt,
          effectiveAt: new Date(10),
          customerId: "org",
          synzaCustomerId,
          planVersionId,
          planId: pack.id,
          purchaseId,
          quantity: expected,
        },
      });
    }
    const before = yield* db.all(log.orderBy("id"));
    const ctx = { db, tables: app };
    const filter = { synzaCustomerId, kind: "purchase.accepted" } as const;
    const page = yield* listActivity(ctx, filter);
    assert.deepStrictEqual(page.data, history);
    assert.deepStrictEqual(yield* db.all(log.orderBy("id")), before);
    yield* db.delete(app.synza_customer, synzaCustomerId);
    yield* db.delete(app.synza_plan_version, planVersionId);
    const deleted = yield* listActivity(ctx, filter);
    assert.deepStrictEqual(
      deleted.data,
      history.map((row) => ({
        ...row,
        payload: { ...row.payload, customerId: null, planId: null },
      })),
    );
  }),
);

// @lat: [[activity#Activity inspection]]
it.effect("bounds selected history before pagination and ignores non-commercial rows", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const ctx = { db, tables: app };
    const { id: synzaCustomerId } = yield* saveCustomer(db, app, { id: "org" });
    const entry = { synzaCustomerId, details: {} };
    const newest = yield* db.serializableTransaction((tx) =>
      Effect.gen(function* () {
        const eligibility = { ...entry, kind: "subscription.eligibility_changed" };
        for (let i = 1; i < 99; i++) {
          yield* tx.insert(log, { ...eligibility, recordedAt: new Date(i) });
        }
        yield* tx.insert(log, { ...entry, kind: "unknown", recordedAt: new Date(100) });
        return yield* tx.insert(log, { ...eligibility, recordedAt: new Date(99) });
      }),
    );
    const page = yield* listActivity(ctx, all);
    assert.lengthOf(page.data, 50);
    assert.deepStrictEqual(page.data[0], {
      name: "subscription.eligibility_changed",
      payload: {
        occurrenceId: newest.id,
        recordedAt: new Date(99),
        effectiveAt: null,
        synzaCustomerId,
        customerId: "org",
        assignment: {
          subscriptionId: null,
          planVersionId: null,
          planId: null,
          interval: null,
          intervalCount: null,
        },
        previousEligibility: null,
        eligibility: null,
      },
    });
    assert.isNotNull(page.nextCursor);
    assert.deepStrictEqual(page.nextCursor.recordedAt, new Date(50));
    const rest = yield* listActivity(ctx, { ...all, after: page.nextCursor });
    assert.lengthOf(rest.data, 50);
    assert.isNull(rest.nextCursor);
    assert.deepStrictEqual(
      yield* listActivity(ctx, { synzaCustomerId: "00000000-0000-4000-8000-000000000001" }),
      { data: [], nextCursor: null },
    );
    const full = yield* listActivity(ctx, { synzaCustomerId, limit: 100 });
    assert.deepStrictEqual(full, { data: [...page.data, ...rest.data], nextCursor: null });
    assert.deepStrictEqual(
      yield* listActivity(ctx, { synzaCustomerId, recordedFrom: new Date(100) }),
      {
        data: [],
        nextCursor: null,
      },
    );
  }),
);

it("exposes the same commercial names on both server surfaces", () => {
  expectTypeOf<{ customerId: string; scope: "all" }>().not.toExtend<ActivityInput>();
  expectTypeOf<{ customerId: string; synzaCustomerId: string }>().not.toExtend<ActivityInput>();
  expectTypeOf<Activity>().toEqualTypeOf<EffectActivity>();
  expectTypeOf<Activity["name"]>().toEqualTypeOf<ActivityKind>();
  expectTypeOf<ActivityKind>().toEqualTypeOf<
    Exclude<BillingEvent["name"], "customer.updated" | "invoice.updated">
  >();
});
