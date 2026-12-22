import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { acceptVersion, prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { deleteCustomer } from "../../../synza/src/customer/operations.ts";
import { check, report } from "../../../synza/src/entitlement/usage.ts";
import { subscribe } from "../../../synza/src/subscription/subscribe.ts";
import { freeSelectionContext } from "../../../synza/test/customer/free.ts";
import { saveCustomer, seedAllocation } from "../../../synza/test/customer/save.ts";
import { authorityClients } from "../../../synza/test/jazz/authority.ts";
import { beforeFirstCommit } from "../../../synza/test/jazz/beforeFirstCommit.ts";

const credits = feature({ id: "credits", kind: "metered", unit: "credit" });
const free = plan({
  id: "free",
  default: true,
  group: "base",
  includes: [credits({ limit: 100, reset: "day" })],
});
const target = { customerId: "org", featureId: "credits" };
const clients = Effect.gen(function* () {
  const { left, right } = yield* authorityClients({ app, permissions });
  const catalog = prepareCatalog([free], "usd");
  yield* acceptVersion(left, app, catalog.entries[0], catalog.currency);
  const customer = yield* saveCustomer(left, app, { id: "org" });
  yield* seedAllocation(left, app, customer.id, free.id);
  return { left, right };
});

// @lat: [[allowance#Stored period marker]]
it.effect("two clients advance a due period once and see each other's deductions", () =>
  Effect.gen(function* () {
    const { left, right } = yield* clients;
    const spend = { ...target, amount: 10 };
    const initialReport = yield* report(
      { db: right, tables: app, plans: [] },
      { ...target, amount: 60 },
    );
    assert.deepStrictEqual(initialReport, { success: true, consumed: 60n });
    const [before] = yield* left.all(app.synza_entitlement);
    assert.strictEqual(before.balance, 40n);
    yield* TestClock.adjust("1 day");
    const nextResetAt = new Date(2 * 86400000);
    const leftReport = yield* report({ db: left, tables: app, plans: [] }, spend);
    assert.deepStrictEqual(leftReport, { success: true, consumed: 10n });
    const rightAccess = yield* check({ db: right, tables: app, plans: [] }, target);
    assert.deepStrictEqual(rightAccess, { allowed: true, balance: { remaining: 90n } });
    const rightEntitlements = yield* right.all(app.synza_entitlement);
    assert.deepStrictEqual(rightEntitlements, [{ ...before, balance: 90n, nextResetAt }]);
    const rightReport = yield* report({ db: right, tables: app, plans: [] }, spend);
    assert.deepStrictEqual(rightReport, { success: true, consumed: 10n });
    const leftEntitlements = yield* left.all(app.synza_entitlement);
    assert.deepStrictEqual(leftEntitlements, [{ ...before, balance: 80n, nextResetAt }]);
  }),
);

// @lat: [[allowance#Atomic acceptance]]
it.effect("a conflict across reset uses a fresh clock and preserves the new deduction", () =>
  Effect.gen(function* () {
    const { left, right } = yield* clients;
    yield* report({ db: left, tables: app, plans: [] }, { ...target, amount: 60 });
    const compete = Effect.gen(function* () {
      yield* TestClock.adjust("1 day");
      const competingReport = yield* report({ db: right, tables: app, plans: [] }, target);
      assert.deepStrictEqual(competingReport, { success: true, consumed: 1n });
    });
    const result = yield* report(
      { db: beforeFirstCommit(left, compete), tables: app, plans: [] },
      {
        ...target,
        amount: 10,
      },
    );
    assert.deepStrictEqual(result, { success: true, consumed: 10n });
    const access = yield* check({ db: right, tables: app, plans: [] }, target);
    assert.deepStrictEqual(access, { allowed: true, balance: { remaining: 89n } });
  }),
);

// @lat: [[allowance#Atomic acceptance]]
it.effect("a competing Customer deletion prevents a stale deduction", () =>
  Effect.gen(function* () {
    const { left, right } = yield* clients;
    const remove = deleteCustomer(
      {
        db: right,
        tables: app,
        provider: {
          customer: {
            readAssociation: () => Effect.succeedNone,
            deleteRemote: () => Effect.die("Unlinked Customer"),
            removeRecords: () => Effect.void,
          },
        },
      },
      { id: "org" },
    ).pipe(Effect.asVoid);
    const error = yield* Effect.flip(
      report({ db: beforeFirstCommit(left, remove), tables: app, plans: [] }, target),
    );
    assert.strictEqual(error._tag, "MissingCustomer");
    const entitlements = yield* right.all(app.synza_entitlement);
    assert.deepStrictEqual(entitlements, []);
  }),
);

// @lat: [[allowance#Atomic acceptance]]
it.effect("clients cannot overspend or grant access after accepted revocation", () =>
  Effect.gen(function* () {
    const { left, right } = yield* clients;
    yield* report({ db: left, tables: app, plans: [] }, { ...target, amount: 90 });
    const spend = { ...target, amount: 7 };
    const competing = Effect.gen(function* () {
      const rightReport = yield* report({ db: right, tables: app, plans: [] }, spend);
      assert.deepStrictEqual(rightReport, { success: true, consumed: 7n });
    });
    const leftReport = yield* report(
      { db: beforeFirstCommit(left, competing), tables: app, plans: [] },
      spend,
    );
    assert.deepStrictEqual(leftReport, { success: false, consumed: 0n });
    const beforeRevocation = yield* check({ db: right, tables: app, plans: [] }, target);
    assert.deepStrictEqual(beforeRevocation, { allowed: true, balance: { remaining: 3n } });
    const [assignment] = yield* left.all(app.synza_subscription);
    yield* left.serializableTransaction((tx) =>
      tx.update(app.synza_subscription, assignment.id, { eligibility: "ineligible" }),
    );
    const afterRevocation = yield* check({ db: right, tables: app, plans: [] }, target);
    assert.deepStrictEqual(afterRevocation, { allowed: false, balance: null });
    const deniedReport = yield* report({ db: right, tables: app, plans: [] }, target);
    assert.deepStrictEqual(deniedReport, { success: false, consumed: 0n });
    const entitlements = yield* left.all(app.synza_entitlement);
    assert.strictEqual(entitlements[0].balance, 3n);
  }),
);

// @lat: [[authorization#Host boundary]]
it.effect.each(["identical", "competing", "recreated"] as const)(
  "preserves the authorized source across a retry with a %s selection",
  (scenario) =>
    Effect.gen(function* () {
      const { left, right } = yield* clients;
      const catalog = prepareCatalog(
        [plan({ id: "a", group: "base" }), plan({ id: "b", group: "base" })],
        "usd",
      );
      for (const entry of catalog.entries) {
        yield* acceptVersion(right, app, entry, catalog.currency);
      }
      const select = (db: JazzDb, planId: string) =>
        subscribe(freeSelectionContext(db, app, catalog), { customerId: "org", planId });
      const compete = Effect.gen(function* () {
        if (scenario === "recreated") {
          yield* deleteCustomer(
            {
              db: right,
              tables: app,
              provider: {
                customer: {
                  readAssociation: () => Effect.succeedNone,
                  deleteRemote: () => Effect.die("Unlinked Customer"),
                  removeRecords: () => Effect.void,
                },
              },
            },
            { id: "org" },
          );
          yield* saveCustomer(right, app, { id: "org" });
        }
        assert.deepStrictEqual(yield* select(right, "a"), { status: "accepted", paymentUrl: null });
      });
      const selection = select(
        beforeFirstCommit(left, compete),
        scenario === "competing" ? "b" : "a",
      );
      if (scenario === "identical")
        assert.deepStrictEqual(yield* selection, { status: "accepted", paymentUrl: null });
      else assert.include(yield* Effect.flip(selection), { code: "CONFLICT" });
      const rows = yield* right.all(
        app.synza_subscription.where({ endedAt: null }).include({ planVersion: true }),
      );
      assert.deepStrictEqual(
        rows.map((row) => row.planVersion?.planId),
        ["a"],
      );
      const events = yield* right.all(app.synza_activity_log);
      assert.lengthOf(
        events.filter((row) => row.kind.startsWith("subscription.")),
        1,
      );
    }),
);

// @lat: [[customer#Free defaults]]
it.effect("concurrent identical HTTP Starts create one assignment and keep accepted usage", () =>
  Effect.gen(function* () {
    const { left, right } = yield* authorityClients({ app, permissions });
    const catalog = prepareCatalog([free], "usd");
    yield* acceptVersion(left, app, catalog.entries[0], catalog.currency);
    const start = (db: JazzDb) => {
      const ctx = freeSelectionContext(db, app, catalog);
      ctx.identify = ({ action }) => (action === "subscribe" ? { id: "org" } : null);
      return subscribe.execute(
        ctx,
        new Request("https://shop.test/synza/api/subscribe", { method: "POST" }),
        {
          planId: free.id,
        },
      );
    };
    const accepted = { status: "accepted", paymentUrl: null } as const;
    const winner = Effect.gen(function* () {
      assert.deepStrictEqual(yield* start(right), accepted);
      const result = yield* report({ db: right, tables: app, plans: [] }, { ...target, amount: 8 });
      assert.deepStrictEqual(result, { success: true, consumed: 8n });
    });
    assert.deepStrictEqual(yield* start(beforeFirstCommit(left, winner)), accepted);
    assert.lengthOf(yield* left.all(app.synza_customer), 1);
    assert.lengthOf(yield* left.all(app.synza_subscription), 1);
    assert.lengthOf(yield* left.all(app.synza_activity_log), 2);
    assert.deepStrictEqual((yield* check({ db: left, tables: app, plans: [] }, target)).balance, {
      remaining: 92n,
    });
  }),
);

// @lat: [[allowance#Reset and lifecycle ordering]]
it.effect.each(["replacement", "report"] as const)(
  "accounts for a concurrent allocation change with %s first",
  (first) =>
    Effect.gen(function* () {
      const { left, right } = yield* clients;
      const next = plan({
        id: "next",
        group: "base",
        includes: [credits({ limit: 5, reset: "day" })],
      });
      const catalog = prepareCatalog([next], "usd");
      yield* acceptVersion(right, app, catalog.entries[0], catalog.currency);
      const [original] = yield* right.all(app.synza_entitlement);
      const replace = Effect.fnUntraced(function* (db: JazzDb) {
        const result = yield* subscribe(freeSelectionContext(db, app, catalog), {
          customerId: "org",
          planId: next.id,
        });
        assert.deepStrictEqual(result, { status: "accepted", paymentUrl: null });
      });
      const spend = Effect.fnUntraced(function* (db: JazzDb) {
        const result = yield* report({ db, tables: app, plans: [] }, { ...target, amount: 7 });
        assert.deepStrictEqual(
          result,
          first === "report" ? { success: true, consumed: 7n } : { success: false, consumed: 0n },
        );
      });
      if (first === "replacement") yield* spend(beforeFirstCommit(left, replace(right)));
      else yield* replace(beforeFirstCommit(right, spend(left)));
      const access = yield* check({ db: left, tables: app, plans: [] }, target);
      assert.deepStrictEqual(access, { allowed: true, balance: { remaining: 5n } });
      const entitlements = yield* right.all(app.synza_entitlement);
      assert.lengthOf(entitlements, 2);
      assert.deepInclude(entitlements, { ...original, balance: first === "report" ? 93n : 100n });
      assert.strictEqual(entitlements.find((row) => row.id !== original.id)?.balance, 5n);
    }),
);
