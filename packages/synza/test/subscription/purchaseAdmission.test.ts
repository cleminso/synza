import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { PurchaseError } from "#subscription/purchase.model.ts";
import {
  hasLiveScheduledAssignment,
  selectAdmission,
  preparePurchase,
  resolvePurchaseIntent,
} from "#subscription/purchaseAdmission.service.ts";
import type {
  PurchaseVersion,
  PurchaseAssignmentFacts,
  PurchaseOperationFacts,
} from "#subscription/purchaseIntegration.model.ts";

const now = new Date("2026-01-10T00:00:00Z");
const version = (
  id: string,
  planId: string,
  groupId: string | null,
  revision = 1n,
): PurchaseVersion => ({
  id,
  planId,
  groupId,
  version: revision,
  name: null,
  isDefault: false,
  amountMinor: null,
  currency: null,
  billingInterval: null,
  taxTreatment: null,
  publishedAt: now,
});
const assignment = (id: string, planVersionId: string): PurchaseAssignmentFacts => ({
  id,
  planVersionId,
  sourceAssignmentId: null,
  phase: "assigned",
  effectiveAt: new Date("2026-01-01T00:00:00Z"),
  activationAcceptedAt: new Date("2026-01-01T00:00:00Z"),
  activationSequence: 1n,
  endedAt: null,
  endSequence: null,
});
const operation = (
  planVersionId: string,
): PurchaseOperationFacts & {
  readonly hasUnresolvedRequests: boolean;
} => ({
  id: "operation",
  customerId: "customer",
  planVersionId,
  requestKey: "key",
  requestedPlanId: "plan",
  requestedTransition: "selectPlan",
  sourceAssignmentId: null,
  resultAssignmentId: null,
  outcome: "unresolved",
  recordedAt: now,
  hasBoundSource: false,
  hasUnresolvedRequests: false,
  localOnly: true,
});
const assertConflict = (evaluate: () => unknown) => {
  try {
    evaluate();
  } catch (error) {
    assert.instanceOf(error, PurchaseError);
    assert.strictEqual((error as PurchaseError).code, "CONFLICT");
    return;
  }
  assert.fail("Expected occupied purchase conflict.");
};

describe("purchase admission facts", () => {
  it.effect("uses invocation destinations until Checkout preparation, not admitted URLs", () =>
    Effect.gen(function* () {
      const prepared = yield* preparePurchase(
        {
          returnUrlBase: "https://new.example",
          approvedReturnOrigins: ["https://new.example"],
        },
        {
          customerId: "customer",
          planId: "plan",
          requestKey: "key",
          successUrl: "/new",
          cancelUrl: "/cancel",
        },
      );
      const retained = {
        ...operation("version"),
        requestedPlanId: "plan",
      };
      const resolved = yield* resolvePurchaseIntent(
        {} as JazzTransaction,
        prepared,
        {
          find: () => Effect.succeed([retained]),
          list: () => Effect.succeed([]),
          readSource: () => Effect.succeed({ hasBinding: false, futureIntent: "none" }),
        },
        { id: "customer" } as never,
      );
      assert.deepStrictEqual(resolved.invocation, {
        successUrl: "https://new.example/new",
        cancelUrl: "https://new.example/cancel",
        approvedReturnOrigins: ["https://new.example"],
      });
    }),
  );
  // @lat: [[subscriptions#Purchase occupancy]]
  it("keeps the occupied logical Plan version before selecting its new Group", () => {
    const old = version("old", "plan", "original");
    const latest = version("latest", "plan", "new-group", 2n);
    const current = assignment("current", old.id);
    const selection = selectAdmission([old, latest], [current], [], "plan", now);
    assert.strictEqual(selection.source, current);
    assert.strictEqual(selection.target, old);
    assert.isTrue(selection.samePlan);
  });

  it("blocks the same logical Plan across versions and Group changes when work is unresolved", () => {
    const old = version("old", "plan", null);
    const latest = version("latest", "plan", "group", 2n);
    assertConflict(() => selectAdmission([old, latest], [], [operation(old.id)], "plan", now));
  });

  it("blocks an unactivated scheduled target without requiring current access", () => {
    const target = version("target", "plan", "group");
    const scheduled = {
      ...assignment("future", target.id),
      phase: "scheduled" as const,
      effectiveAt: null,
      activationAcceptedAt: null,
      activationSequence: null,
    };
    assertConflict(() => selectAdmission([target], [scheduled], [], "plan", now));
  });

  it("permits ended history and keeps different ungrouped Plans independent", () => {
    const first = version("first", "first", null);
    const second = version("second", "second", null);
    const ended = {
      ...assignment("ended", second.id),
      phase: "ended" as const,
      endedAt: now,
      endSequence: 2n,
    };
    const selection = selectAdmission(
      [first, second],
      [assignment("current", first.id), ended],
      [],
      "second",
      now,
    );
    assert.isUndefined(selection.source);
    assert.strictEqual(selection.target, second);
  });

  // @lat: [[subscriptions#External schedule closure]]
  it("releases a scheduled operation fence only for its correctly linked retired target", () => {
    const retained = {
      ...operation("target"),
      outcome: "scheduled" as const,
      sourceAssignmentId: "source",
      resultAssignmentId: "future",
    };
    const retired = {
      ...assignment("future", "target"),
      phase: "ended" as const,
      sourceAssignmentId: "source",
      effectiveAt: null,
      activationAcceptedAt: null,
      activationSequence: null,
      endedAt: now,
      endSequence: 2n,
    };
    assert.isFalse(hasLiveScheduledAssignment(retained, [retired], now));
    assert.throws(() =>
      hasLiveScheduledAssignment(retained, [{ ...retired, sourceAssignmentId: "other" }], now),
    );
    assert.throws(() => hasLiveScheduledAssignment(retained, [], now));
  });
});
