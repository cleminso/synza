import { assert, it } from "@effect/vitest";
import { Effect, Result } from "effect";
import { TestClock } from "effect/testing";
import type { JazzDb } from "jazz-tools/effect";

import { feature, plan } from "synza/catalog";

import { app } from "#jazz/bindings/jazz.generated.ts";
import permissions from "#jazz/bindings/jazz.permissions.json" with { type: "json" };

import { retainCatalog } from "../../../synza/src/catalog/retention.ts";
import { prepareCatalog } from "../../../synza/src/catalog/versions.ts";
import { deleteCustomer } from "../../../synza/src/customer/operations.ts";
import { check, report } from "../../../synza/src/entitlement/usage.ts";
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
  yield* retainCatalog(left, app, prepareCatalog([free], "usd"));
  const customer = yield* saveCustomer(left, app, { id: "org" });
  yield* seedAllocation(left, app, customer.id, free.id);
  return { left, right };
});

// @lat: [[allowance#Stored period marker]]
it.effect("two clients advance a due period once and see each other's deductions", () =>
  Effect.gen(function* () {
    const { left, right } = yield* clients;
    const spend = { ...target, amount: 10 };
    const initialReport = yield* report(right, app, [], { ...target, amount: 60 });
    assert.deepStrictEqual(initialReport, {
      success: true,
      consumed: 60n,
    });
    const [before] = yield* left.all(app.synza_entitlement);
    assert.strictEqual(before.balance, 40n);
    yield* TestClock.adjust("1 day");
    const nextResetAt = new Date(2 * 86400000);
    const leftReport = yield* report(left, app, [], spend);
    assert.deepStrictEqual(leftReport, { success: true, consumed: 10n });
    const rightAccess = yield* check(right, app, [], target);
    assert.deepStrictEqual(rightAccess, {
      allowed: true,
      balance: { remaining: 90n },
    });
    const rightEntitlements = yield* right.all(app.synza_entitlement);
    assert.deepStrictEqual(rightEntitlements, [{ ...before, balance: 90n, nextResetAt }]);
    const rightReport = yield* report(right, app, [], spend);
    assert.deepStrictEqual(rightReport, { success: true, consumed: 10n });
    const leftEntitlements = yield* left.all(app.synza_entitlement);
    assert.deepStrictEqual(leftEntitlements, [{ ...before, balance: 80n, nextResetAt }]);
  }),
);

// @lat: [[allowance#Atomic acceptance]]
it.effect("a conflict across reset uses a fresh clock and preserves the new deduction", () =>
  Effect.gen(function* () {
    const { left, right } = yield* clients;
    yield* report(left, app, [], { ...target, amount: 60 });
    const compete = Effect.gen(function* () {
      yield* TestClock.adjust("1 day");
      const competingReport = yield* report(right, app, [], target);
      assert.deepStrictEqual(competingReport, {
        success: true,
        consumed: 1n,
      });
    });
    const result = yield* report(beforeFirstCommit(left, compete), app, [], {
      ...target,
      amount: 10,
    });
    assert.deepStrictEqual(result, { success: true, consumed: 10n });
    const access = yield* check(right, app, [], target);
    assert.deepStrictEqual(access, {
      allowed: true,
      balance: { remaining: 89n },
    });
  }),
);

// @lat: [[allowance#Atomic acceptance]]
it.effect("a competing Customer deletion prevents a stale deduction", () =>
  Effect.gen(function* () {
    const { left, right } = yield* clients;
    const remove = deleteCustomer(
      right,
      app,
      { id: "org" },
      {
        readAssociation: () => Effect.succeedNone,
        deleteRemote: () => Effect.die("Unlinked Customer"),
        removeRecords: () => Effect.void,
      },
    ).pipe(Effect.asVoid);
    const error = yield* Effect.flip(report(beforeFirstCommit(left, remove), app, [], target));
    assert.strictEqual(error._tag, "MissingCustomer");
    const entitlements = yield* right.all(app.synza_entitlement);
    assert.deepStrictEqual(entitlements, []);
  }),
);

// @lat: [[allowance#Atomic acceptance]]
it.effect("clients cannot overspend or grant access after accepted revocation", () =>
  Effect.gen(function* () {
    const { left, right } = yield* clients;
    yield* report(left, app, [], { ...target, amount: 90 });
    const spend = { ...target, amount: 7 };
    const competing = Effect.gen(function* () {
      const rightReport = yield* report(right, app, [], spend);
      assert.deepStrictEqual(rightReport, { success: true, consumed: 7n });
    });
    const leftReport = yield* report(beforeFirstCommit(left, competing), app, [], spend);
    assert.deepStrictEqual(leftReport, {
      success: false,
      consumed: 0n,
    });
    const beforeRevocation = yield* check(right, app, [], target);
    assert.deepStrictEqual(beforeRevocation, {
      allowed: true,
      balance: { remaining: 3n },
    });
    const [assignment] = yield* left.all(app.synza_subscription);
    yield* left.serializableTransaction((tx) =>
      tx.update(app.synza_subscription, assignment.id, { eligibility: "ineligible" }),
    );
    const afterRevocation = yield* check(right, app, [], target);
    assert.deepStrictEqual(afterRevocation, { allowed: false, balance: null });
    const deniedReport = yield* report(right, app, [], target);
    assert.deepStrictEqual(deniedReport, { success: false, consumed: 0n });
    const entitlements = yield* left.all(app.synza_entitlement);
    assert.strictEqual(entitlements[0].balance, 3n);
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
      const [version] = yield* retainCatalog(right, app, prepareCatalog([next], "usd"));
      const { planVersionId } = Result.getOrThrow(version);
      const [original] = yield* right.all(app.synza_entitlement);
      const [source] = yield* right.all(app.synza_subscription);
      const replace = (db: JazzDb) =>
        db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_subscription, source.id, { endedAt: new Date(0) });
            const assignment = yield* tx.insert(app.synza_subscription, {
              customerId: source.customerId,
              planVersionId,
              phase: "accepted",
              eligibility: "eligible",
              activatedAt: new Date(0),
            });
            yield* tx.insert(app.synza_entitlement, {
              customerId: source.customerId,
              featureId: original.featureId,
              subscriptionId: assignment.id,
              limit: 5n,
              balance: 5n,
              nextResetAt: original.nextResetAt,
            });
          }),
        );
      const spend = Effect.fnUntraced(function* (db: JazzDb) {
        const result = yield* report(db, app, [], { ...target, amount: 7 });
        assert.deepStrictEqual(
          result,
          first === "report" ? { success: true, consumed: 7n } : { success: false, consumed: 0n },
        );
      });
      if (first === "replacement") yield* spend(beforeFirstCommit(left, replace(right)));
      else yield* replace(beforeFirstCommit(right, spend(left)));
      const access = yield* check(left, app, [], target);
      assert.deepStrictEqual(access, {
        allowed: true,
        balance: { remaining: 5n },
      });
      const entitlements = yield* right.all(app.synza_entitlement);
      assert.lengthOf(entitlements, 2);
      assert.deepInclude(entitlements, { ...original, balance: first === "report" ? 93n : 100n });
      assert.strictEqual(entitlements.find((row) => row.id !== original.id)?.balance, 5n);
    }),
);
