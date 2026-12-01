import { assert, describe, it } from "@effect/vitest";

import {
  allowanceAt,
  currentAllowances,
  eligibleAt,
  reconcileEntitlementAccounting,
  type Predecessor,
} from "../../src/entitlement/accounting.model.ts";
import {
  checkAllowance,
  initialMeteredAllowance,
  prepareConsumption,
} from "../../src/entitlement/entitlement.model.ts";
import { readReceiptResult } from "../../src/entitlement/entitlement.read.ts";
import type {
  Assignment,
  Entitlement,
  Inclusion,
} from "../../src/entitlement/entitlement.tables.ts";
import { SynzaError } from "../../src/error/synzaError.ts";

const at = (day: number) => new Date(Date.UTC(2024, 0, day));
const assignment = (overrides: Partial<Assignment> = {}): Assignment => ({
  id: "assignment",
  customerId: "customer",
  planVersionId: "version",
  sourceAssignmentId: null,
  phase: "assigned",
  effectiveAt: at(1),
  activationAcceptedAt: at(1),
  activationSequence: 1n,
  endedAt: null,
  endSequence: null,
  coverageEndsAt: null,
  ...overrides,
});
const terms = (overrides: Partial<Inclusion> = {}): Inclusion => ({
  id: "inclusion",
  planVersionId: "version",
  featureId: "feature",
  limit: 100n,
  resetInterval: "day",
  replacementPolicy: "fresh",
  ...overrides,
});
const entitlement = (overrides: Partial<Entitlement> = {}): Entitlement => ({
  id: "entitlement",
  customerId: "customer",
  subscriptionId: "assignment",
  productFeatureId: "inclusion",
  featureId: "feature",
  limit: null,
  anchorAt: null,
  periodId: null,
  periodOrdinal: null,
  baseConsumed: null,
  periodGranted: false,
  recordedAt: at(1),
  updatedAt: at(1),
  ...overrides,
});
const reconcile = (
  row: Entitlement,
  assigned = assignment(),
  inclusion = terms(),
  asOf = at(1),
  predecessor?: Predecessor,
) =>
  reconcileEntitlementAccounting(row, assigned, inclusion, {
    asOf,
    predecessor,
  });
const initialized = (overrides: Partial<Entitlement> = {}) =>
  entitlement({ ...initialMeteredAllowance(100n, at(1), "allocation"), ...overrides });
const continued = (source: Entitlement, limit: bigint, effectiveAt = at(1), asOf = effectiveAt) =>
  reconcile(
    entitlement({ id: `${source.id}-next` }),
    assignment({ effectiveAt, sourceAssignmentId: "source" }),
    terms({ limit, replacementPolicy: "continue" }),
    asOf,
    { entitlement: source, resetInterval: "day" },
  );
const assertConsumptionConflict = (consume: () => unknown) => {
  try {
    consume();
  } catch (error) {
    if (!(error instanceof SynzaError)) throw error;
    assert.strictEqual(error.code, "CONFLICT");
    return;
  }
  assert.fail("Expected consumption to fail with CONFLICT.");
};

// @lat: [[allowances#Safety requirements]]
describe("current-period allowance accounting", () => {
  it("uses the native finite coverage end as a half-open bound", () => {
    const assigned = { ...assignment(), coverageEndsAt: at(2) };
    assert.isTrue(eligibleAt(assigned, at(1)));
    assert.isFalse(eligibleAt(assigned, at(2)));
    assert.isFalse(eligibleAt(assigned, at(3)));
  });

  it.each([at(1), at(0), new Date(NaN)])(
    "rejects invalid activated coverage bounds",
    (coverageEndsAt) => {
      const assigned = { ...assignment(), coverageEndsAt };
      assert.throws(() => eligibleAt(assigned, at(1)));
      assert.throws(() => reconcile(initialized(), assigned));
    },
  );

  it("does not treat null coverage as activation for scheduled or retired targets", () => {
    for (const phase of ["scheduled", "ended"] as const) {
      const assigned = {
        ...assignment(),
        phase,
        effectiveAt: null,
        activationAcceptedAt: null,
        activationSequence: null,
        coverageEndsAt: null,
      };
      assert.isFalse(eligibleAt(assigned, at(2)));
      assert.strictEqual(reconcile(entitlement(), assigned).anchorAt, null);
    }
  });

  it("initializes once and retains consumed units and allocation identity on reentry", () => {
    const first = reconcile(entitlement());
    assert.strictEqual(first.periodGranted, true);
    const consumed = { ...first, baseConsumed: 37n };
    const repeated = reconcile(consumed);
    assert.strictEqual(repeated, consumed);
    assert.strictEqual(repeated.baseConsumed, 37n);
    assert.strictEqual(repeated.periodId, first.periodId);
    assert.strictEqual(initialMeteredAllowance(1n, at(1), "setup").periodGranted, true);
  });

  it("does not initialize a scheduled or future target", () => {
    const row = entitlement();
    assert.strictEqual(reconcile(row, assignment({ phase: "scheduled" })), row);
    assert.strictEqual(reconcile(row, assignment({ effectiveAt: at(2) })), row);
  });

  // @lat: [[allowances#Replacement policies]]
  it("inherits one cumulative count through Continue chains and downgrade then upgrade", () => {
    const source = initialized({ baseConsumed: 40n });
    const middle = continued(source, 30n);
    assert.strictEqual(middle.baseConsumed, 40n);
    assert.strictEqual(middle.periodGranted, true);
    const next = continued({ ...middle, baseConsumed: 50n }, 200n);
    assert.strictEqual(next.baseConsumed, 50n);
    assert.strictEqual(next.periodId, source.periodId);
    assert.deepStrictEqual(next.anchorAt, source.anchorAt);
    const balance = allowanceAt(next, assignment(), terms({ limit: 200n }), at(1));
    assert.strictEqual(balance?.kind === "metered" && balance.remaining, 150n);
  });

  it("does not refill an earned exhausted Continue period on duplicate coverage reconciliation", () => {
    const target = continued(initialized({ baseConsumed: 100n }), 20n);
    const repeated = reconcile(
      target,
      assignment({ sourceAssignmentId: "source" }),
      terms({ limit: 20n, replacementPolicy: "continue" }),
    );
    assert.strictEqual(repeated.baseConsumed, 100n);
    assert.strictEqual(repeated.limit, 20n);
    assert.strictEqual(repeated.periodGranted, true);
    assert.strictEqual(repeated, target);
  });

  it("earns target terms at Continue activation even when the inherited period was unearned", () => {
    const expired = assignment({
      coverageEndsAt: at(2),
    });
    const source = reconcile(initialized({ baseConsumed: 80n }), expired, terms(), at(2));
    assert.strictEqual(source.periodGranted, false);
    assert.strictEqual(source.baseConsumed, 0n);
    const effectiveAt = new Date(at(2).getTime() + 1000);
    const targetAssignment = assignment({
      effectiveAt,
      sourceAssignmentId: "source",
      coverageEndsAt: null,
    });
    const targetTerms = terms({ limit: 20n, replacementPolicy: "continue" });
    const target = reconcile(entitlement(), targetAssignment, targetTerms, effectiveAt, {
      entitlement: source,
      resetInterval: "day",
    });
    assert.strictEqual(target.periodId, source.periodId);
    assert.strictEqual(target.periodOrdinal, 1n);
    assert.strictEqual(target.limit, 20n);
    assert.strictEqual(target.baseConsumed, 0n);
    assert.strictEqual(target.periodGranted, true);
    const consumed = { ...target, baseConsumed: 20n };
    assert.strictEqual(reconcile(consumed, targetAssignment, targetTerms, effectiveAt), consumed);
  });

  it("Fresh starts a new schedule and does not inherit consumption", () => {
    const target = reconcile(
      entitlement(),
      assignment({ effectiveAt: at(2), sourceAssignmentId: "source" }),
      terms({ limit: 20n }),
      at(2),
      { entitlement: initialized({ baseConsumed: 80n }), resetInterval: "day" },
    );
    assert.deepStrictEqual(target.anchorAt, at(2));
    assert.strictEqual(target.baseConsumed, 0n);
    assert.notStrictEqual(target.periodId, "allocation");
    assert.strictEqual(target.limit, 20n);
  });

  it("renews Continue with target terms and keeps the inherited schedule", () => {
    const target = continued(initialized({ baseConsumed: 80n }), 20n);
    const renewed = reconcile(
      target,
      assignment({ sourceAssignmentId: "source" }),
      terms({ limit: 20n, replacementPolicy: "continue" }),
      at(2),
    );
    assert.strictEqual(renewed.limit, 20n);
    assert.strictEqual(renewed.baseConsumed, 0n);
    assert.strictEqual(renewed.periodGranted, true);
    assert.notStrictEqual(renewed.periodId, target.periodId);
    assert.deepStrictEqual(renewed.anchorAt, target.anchorAt);
  });

  // @lat: [[allowances#Renewal boundaries]]
  it("gives the target one allocation at the exact boundary with or without prior source maintenance", () => {
    const source = initialized({ baseConsumed: 80n });
    const ended = assignment({ phase: "ended", endedAt: at(2), endSequence: 2n });
    const cutoff = reconcile(source, ended, terms(), at(2));
    assert.strictEqual(cutoff.periodOrdinal, 0n);
    const direct = continued(cutoff, 20n, at(2));
    const renewed = reconcile(source, assignment(), terms(), at(2));
    const afterMaintenance = continued(renewed, 20n, at(2));
    for (const target of [direct, afterMaintenance]) {
      assert.strictEqual(target.periodOrdinal, 1n);
      assert.strictEqual(target.baseConsumed, 0n);
      assert.strictEqual(target.limit, 20n);
      assert.deepStrictEqual(target.anchorAt, at(1));
    }
    assert.strictEqual(afterMaintenance.periodId, renewed.periodId);
  });

  it("keeps consumption accepted before exact-boundary replacement and refuses the reverse order", () => {
    const renewed = reconcile(initialized(), assignment(), terms(), at(2));
    const sourceAllowance = allowanceAt(renewed, assignment(), terms(), at(2));
    assert.isTrue(sourceAllowance?.kind === "metered");
    if (sourceAllowance?.kind !== "metered") throw new Error("Expected metered allowance");
    const accepted = prepareConsumption([sourceAllowance], 80n);
    const endedSource = reconcile(
      { ...renewed, baseConsumed: accepted.updates[0]!.baseConsumed },
      assignment({ phase: "ended", endedAt: at(2), endSequence: 2n }),
      terms(),
      at(2),
    );
    assert.strictEqual(endedSource.periodOrdinal, 1n);
    assert.strictEqual(endedSource.baseConsumed, 80n);
    const target = continued(endedSource, 20n, at(2));
    assert.deepStrictEqual(accepted.result, { success: true, consumed: 80n });
    assert.strictEqual(target.baseConsumed, 80n);
    const targetAllowance = allowanceAt(target, assignment(), terms({ limit: 20n }), at(2));
    if (targetAllowance?.kind !== "metered") throw new Error("Expected metered allowance");
    assert.strictEqual(targetAllowance.remaining, 0n);
    const beforeReport = continued(renewed, 20n, at(2));
    const beforeAllowance = allowanceAt(beforeReport, assignment(), terms({ limit: 20n }), at(2));
    if (beforeAllowance?.kind !== "metered") throw new Error("Expected metered allowance");
    assert.deepStrictEqual(prepareConsumption([beforeAllowance], 80n), {
      result: { success: false, consumed: 0n },
      updates: [],
    });
  });

  // @lat: [[subscriptions#Late confirmation of existing coverage]]
  it("repairs only the unearned current period after maintenance, once", () => {
    const expired = assignment({
      coverageEndsAt: at(2),
    });
    const missed = reconcile(initialized({ baseConsumed: 80n }), expired, terms(), at(4));
    assert.strictEqual(missed.periodOrdinal, 3n);
    assert.strictEqual(missed.periodGranted, false);
    assert.strictEqual(missed.limit, 0n);
    const repaired = reconcile(missed, assignment(), terms(), at(4));
    assert.strictEqual(repaired.limit, 100n);
    assert.strictEqual(repaired.periodGranted, true);
    assert.strictEqual(repaired.periodId, missed.periodId);
    const consumed = { ...repaired, baseConsumed: 100n };
    assert.strictEqual(reconcile(consumed, assignment(), terms(), at(4)), consumed);
    const reconfirmed = assignment({
      coverageEndsAt: at(10),
    });
    assert.strictEqual(reconcile(consumed, reconfirmed, terms(), at(4)), consumed);
  });

  it("gives the same current balance when late coverage arrives before maintenance", () => {
    const current = reconcile(initialized({ baseConsumed: 80n }), assignment(), terms(), at(5));
    assert.strictEqual(current.periodOrdinal, 4n);
    assert.strictEqual(current.limit, 100n);
    assert.strictEqual(current.baseConsumed, 0n);
    assert.strictEqual(current.periodGranted, true);
    const repeated = reconcile(current, assignment(), terms(), at(5));
    assert.strictEqual(repeated, current);
  });

  it("does not grant expired coverage a reset or grace during later maintenance", () => {
    const expired = assignment({
      coverageEndsAt: at(2),
    });
    const missed = reconcile(initialized(), expired, terms(), new Date(at(3).getTime() + 2000));
    assert.strictEqual(missed.limit, 0n);
    assert.strictEqual(missed.periodGranted, false);
    assert.strictEqual(
      reconcile(missed, expired, terms(), new Date(at(3).getTime() + 3000)),
      missed,
    );
    const renewed = reconcile(missed, expired, terms(), at(4));
    assert.strictEqual(renewed.limit, 0n);
    assert.strictEqual(renewed.periodGranted, false);
    assert.isUndefined(allowanceAt(renewed, expired, terms(), at(4)));
  });

  it("does not grant or renew an ended source at or after its cutoff", () => {
    const ended = assignment({ phase: "ended", endedAt: at(2), endSequence: 3n });
    const row = reconcile(initialized({ baseConsumed: 80n }), ended, terms(), at(5));
    assert.strictEqual(row.periodOrdinal, 0n);
    assert.strictEqual(row.baseConsumed, 80n);
    assert.isUndefined(allowanceAt(row, ended, terms(), at(5)));
  });

  it("does not restore expired units when only an earlier missed boundary becomes covered", () => {
    const gap = assignment({
      coverageEndsAt: at(2),
    });
    const missed = reconcile(initialized(), gap, terms(), at(4));
    const confirmedEarlier = assignment({
      coverageEndsAt: at(3),
    });
    assert.strictEqual(reconcile(missed, confirmedEarlier, terms(), at(4)), missed);
    assert.strictEqual(missed.limit, 0n);
    assert.strictEqual(missed.periodGranted, false);
  });

  // @lat: [[allowances#Consumption ordering]]
  it("consumes the earlier reset before an older original boundary or lower identity", () => {
    const weeklyAssignment = assignment({ id: "weekly", planVersionId: "weekly-version" });
    const dailyAssignment = assignment({
      id: "daily",
      planVersionId: "daily-version",
      effectiveAt: at(3),
      activationAcceptedAt: at(3),
      coverageEndsAt: null,
    });
    const weeklyTerms = terms({
      id: "weekly-inclusion",
      planVersionId: "weekly-version",
      resetInterval: "week",
    });
    const dailyTerms = terms({ id: "daily-inclusion", planVersionId: "daily-version" });
    const weekly = initialized({
      id: "weekly-entitlement",
      subscriptionId: weeklyAssignment.id,
      productFeatureId: weeklyTerms.id,
      periodId: "a",
    });
    const daily = initialized({
      id: "daily-entitlement",
      subscriptionId: dailyAssignment.id,
      productFeatureId: dailyTerms.id,
      anchorAt: at(3),
      periodId: "z",
    });
    const ordered = currentAllowances(
      [weekly, daily],
      new Map([
        [weeklyAssignment.id, weeklyAssignment],
        [dailyAssignment.id, dailyAssignment],
      ]),
      new Map([
        [weeklyTerms.id, weeklyTerms],
        [dailyTerms.id, dailyTerms],
      ]),
      at(3),
    ).allocations;
    assert.deepStrictEqual(
      ordered.map((entry) => entry.allocationId),
      ["z", "a"],
    );
    assert.deepStrictEqual(
      ordered.map((entry) => entry.resetAt),
      [at(4), at(8)],
    );
    assert.deepStrictEqual(prepareConsumption(ordered, 80n), {
      result: { success: true, consumed: 80n },
      updates: [{ entitlementId: daily.id, baseConsumed: 80n }],
    });
    assert.strictEqual(weekly.baseConsumed, 0n);
  });

  it("orders equal resets by original boundary before stable allocation identity", () => {
    const weeklyAssignment = assignment({ id: "weekly" });
    const dailyAssignment = assignment({
      id: "daily",
      planVersionId: "daily-version",
      effectiveAt: at(7),
      activationAcceptedAt: at(7),
      coverageEndsAt: null,
    });
    const weeklyTerms = terms({ resetInterval: "week" });
    const dailyTerms = terms({ id: "daily-inclusion", planVersionId: "daily-version" });
    const weekly = initialized({ id: "weekly", subscriptionId: "weekly", periodId: "z" });
    const daily = initialized({
      id: "daily",
      subscriptionId: "daily",
      productFeatureId: dailyTerms.id,
      anchorAt: at(7),
      periodId: "a",
    });
    const ordered = currentAllowances(
      [daily, weekly],
      new Map([
        [weeklyAssignment.id, weeklyAssignment],
        [dailyAssignment.id, dailyAssignment],
      ]),
      new Map([
        [weeklyTerms.id, weeklyTerms],
        [dailyTerms.id, dailyTerms],
      ]),
      at(7),
    ).allocations;
    assert.deepStrictEqual(
      ordered.map((entry) => entry.allocationId),
      ["z", "a"],
    );
    assert.deepStrictEqual(ordered[0]!.resetAt, ordered[1]!.resetAt);
  });

  it("uses stable allocation identity when both boundaries are equal", () => {
    const assignments = [
      assignment({ id: "first" }),
      assignment({ id: "second", planVersionId: "second-version" }),
    ];
    const secondTerms = terms({ id: "second-inclusion", planVersionId: "second-version" });
    const ordered = currentAllowances(
      [
        initialized({
          id: "a-entitlement",
          subscriptionId: "second",
          productFeatureId: secondTerms.id,
          periodId: "b",
        }),
        initialized({ id: "z-entitlement", subscriptionId: "first", periodId: "a" }),
      ],
      new Map(assignments.map((row) => [row.id, row])),
      new Map([
        ["inclusion", terms()],
        [secondTerms.id, secondTerms],
      ]),
      at(1),
    ).allocations;
    assert.deepStrictEqual(
      ordered.map((entry) => entry.entitlement.id),
      ["z-entitlement", "a-entitlement"],
    );
    assert.deepStrictEqual(prepareConsumption(ordered, 1n), {
      result: { success: true, consumed: 1n },
      updates: [{ entitlementId: "z-entitlement", baseConsumed: 1n }],
    });
  });

  it("splits consumption across stable allocation order without partial consumption on refusal", () => {
    const assignments = [
      assignment({ id: "first" }),
      assignment({ id: "second", planVersionId: "second-version" }),
    ];
    const secondTerms = terms({ id: "second-inclusion", planVersionId: "second-version" });
    const allocations = currentAllowances(
      [
        initialized({
          id: "second",
          subscriptionId: "second",
          productFeatureId: secondTerms.id,
          periodId: "b",
          baseConsumed: 80n,
        }),
        initialized({ id: "first", subscriptionId: "first", periodId: "a", baseConsumed: 90n }),
      ],
      new Map(assignments.map((row) => [row.id, row])),
      new Map([
        ["inclusion", terms()],
        [secondTerms.id, secondTerms],
      ]),
      at(1),
    ).allocations;
    assert.deepStrictEqual(prepareConsumption(allocations, 15n), {
      result: { success: true, consumed: 15n },
      updates: [
        { entitlementId: "first", baseConsumed: 100n },
        { entitlementId: "second", baseConsumed: 85n },
      ],
    });
    assert.deepStrictEqual(prepareConsumption(allocations, 31n), {
      result: { success: false, consumed: 0n },
      updates: [],
    });
    assert.strictEqual(allocations[0]!.entitlement.baseConsumed, 90n);
    assert.strictEqual(allocations[1]!.entitlement.baseConsumed, 80n);
  });

  it("retains a January 31 anchor through February clamping and Continue", () => {
    const anchor = new Date("2024-01-31T12:30:00.000Z");
    const february = new Date("2024-02-29T12:30:00.000Z");
    const march = new Date("2024-03-31T12:30:00.000Z");
    const assigned = assignment({
      effectiveAt: anchor,
      coverageEndsAt: null,
    });
    const inclusion = terms({ resetInterval: "month" });
    const source = reconcile(
      entitlement(initialMeteredAllowance(100n, anchor, "january")),
      assigned,
      inclusion,
      february,
    );
    assert.strictEqual(source.periodOrdinal, 1n);
    const effectiveAt = new Date("2024-03-01T12:30:00.000Z");
    const targetAssignment = {
      ...assigned,
      effectiveAt,
      sourceAssignmentId: "source",
    };
    const targetTerms = terms({ resetInterval: "month", replacementPolicy: "continue" });
    const target = reconcile(entitlement(), targetAssignment, targetTerms, effectiveAt, {
      entitlement: { ...source, baseConsumed: 30n },
      resetInterval: "month",
    });
    assert.strictEqual(target.periodId, source.periodId);
    assert.strictEqual(target.baseConsumed, 30n);
    const allowance = allowanceAt(target, targetAssignment, targetTerms, effectiveAt);
    if (allowance?.kind !== "metered") throw new Error("Expected metered allowance");
    assert.deepStrictEqual(allowance.allocationAt, february);
    assert.deepStrictEqual(allowance.resetAt, march);
    const renewed = reconcile(target, targetAssignment, targetTerms, march);
    assert.deepStrictEqual(renewed.anchorAt, anchor);
    assert.strictEqual(renewed.periodOrdinal, 2n);
    assert.strictEqual(renewed.baseConsumed, 0n);
  });

  it("rejects an earlier evaluation instant and consumes the current period at fresh time", () => {
    const renewed = reconcile(initialized(), assignment(), terms(), at(2));
    assert.throws(() => allowanceAt(renewed, assignment(), terms(), at(1)), /advanced/);
    const current = allowanceAt(renewed, assignment(), terms(), at(2));
    if (current?.kind !== "metered") throw new Error("Expected metered allowance");
    assert.deepStrictEqual(prepareConsumption([current], 1n), {
      result: { success: true, consumed: 1n },
      updates: [{ entitlementId: renewed.id, baseConsumed: 1n }],
    });
    assert.strictEqual(renewed.baseConsumed, 0n);
  });

  // @lat: [[storage#Report acceptance]]
  // @lat: [[allowances#Replacement policies]]
  it.each([
    { name: "initialized Continue", initialized: true, policy: "continue", blocked: true },
    {
      name: "uninitialized future Continue",
      initialized: false,
      policy: "continue",
      blocked: false,
    },
    { name: "Fresh", initialized: true, policy: "fresh", blocked: false },
    {
      name: "another Feature",
      initialized: true,
      policy: "continue",
      featureId: "other",
      blocked: false,
    },
    {
      name: "another Customer",
      initialized: true,
      policy: "continue",
      customerId: "other",
      blocked: false,
    },
    {
      name: "another predecessor",
      initialized: true,
      policy: "continue",
      sourceAssignmentId: "other",
      blocked: false,
    },
  ] as const)("guards source deductions for $name", (scenario) => {
    const activationAt = new Date(at(1).getTime() + 1000);
    const source = initialized({ limit: 10n });
    const targetTerms = terms({
      id: "target-inclusion",
      planVersionId: "target-version",
      replacementPolicy: scenario.policy,
      featureId: "featureId" in scenario ? scenario.featureId : "feature",
      limit: 10n,
    });
    const targetAssignment = assignment({
      id: "target",
      planVersionId: targetTerms.planVersionId,
      customerId: "customerId" in scenario ? scenario.customerId : "customer",
      sourceAssignmentId:
        "sourceAssignmentId" in scenario ? scenario.sourceAssignmentId : "assignment",
      effectiveAt: activationAt,
      activationAcceptedAt: activationAt,
      activationSequence: 2n,
    });
    const target = entitlement({
      ...(scenario.initialized ? initialMeteredAllowance(10n, at(1), "allocation") : {}),
      id: "target-entitlement",
      subscriptionId: targetAssignment.id,
      customerId: targetAssignment.customerId,
      productFeatureId: targetTerms.id,
      featureId: targetTerms.featureId,
    });
    const evaluated = currentAllowances(
      [source, target],
      new Map([
        ["assignment", assignment({ phase: "ended", endedAt: activationAt, endSequence: 2n })],
        [targetAssignment.id, targetAssignment],
      ]),
      new Map([
        ["inclusion", terms({ limit: 10n })],
        [targetTerms.id, targetTerms],
      ]),
      at(1),
    );
    assert.deepStrictEqual(
      evaluated.unsafeSourceEntitlementIds,
      new Set(scenario.blocked ? [source.id] : []),
    );
    if (scenario.blocked) {
      assertConsumptionConflict(() =>
        prepareConsumption(evaluated.allocations, 2n, evaluated.unsafeSourceEntitlementIds),
      );
      assert.deepStrictEqual(
        prepareConsumption(evaluated.allocations, 11n, evaluated.unsafeSourceEntitlementIds),
        { result: { success: false, consumed: 0n }, updates: [] },
      );
      const unrelated = allowanceAt(
        initialized({
          id: "unrelated",
          subscriptionId: "unrelated-assignment",
          productFeatureId: "unrelated-inclusion",
          limit: 10n,
        }),
        assignment({ id: "unrelated-assignment", planVersionId: "unrelated-version" }),
        terms({ id: "unrelated-inclusion", planVersionId: "unrelated-version", limit: 10n }),
        at(1),
      );
      if (unrelated?.kind !== "metered") throw new Error("Expected metered allowance");
      assert.deepStrictEqual(
        prepareConsumption(
          [unrelated, ...evaluated.allocations],
          2n,
          evaluated.unsafeSourceEntitlementIds,
        ),
        {
          result: { success: true, consumed: 2n },
          updates: [{ entitlementId: "unrelated", baseConsumed: 2n }],
        },
      );
      assertConsumptionConflict(() =>
        prepareConsumption(
          [unrelated, ...evaluated.allocations],
          12n,
          evaluated.unsafeSourceEntitlementIds,
        ),
      );
      assert.strictEqual(unrelated.entitlement.baseConsumed, 0n);
    } else {
      assert.deepStrictEqual(
        prepareConsumption(evaluated.allocations, 2n, evaluated.unsafeSourceEntitlementIds),
        {
          result: { success: true, consumed: 2n },
          updates: [{ entitlementId: source.id, baseConsumed: 2n }],
        },
      );
    }
    assert.strictEqual(source.baseConsumed, 0n);
  });

  it("retains initialized same-boundary Continue evidence when its allocation is excluded", () => {
    const activationAt = new Date(at(1).getTime() + 1000);
    const source = initialized({ limit: 10n });
    const middle = initialized({
      id: "middle-entitlement",
      subscriptionId: "middle",
      productFeatureId: "middle-inclusion",
      limit: 10n,
    });
    const future = entitlement({
      ...initialMeteredAllowance(10n, activationAt, "fresh-allocation"),
      id: "future-entitlement",
      subscriptionId: "future",
      productFeatureId: "future-inclusion",
    });
    const evaluated = currentAllowances(
      [source, future],
      new Map([
        ["assignment", assignment({ phase: "ended", endedAt: activationAt, endSequence: 2n })],
        [
          "middle",
          assignment({
            id: "middle",
            planVersionId: "middle-version",
            sourceAssignmentId: "assignment",
            phase: "ended",
            effectiveAt: activationAt,
            activationAcceptedAt: activationAt,
            activationSequence: 2n,
            endedAt: activationAt,
            endSequence: 3n,
          }),
        ],
        [
          "future",
          assignment({
            id: "future",
            planVersionId: "future-version",
            sourceAssignmentId: "middle",
            effectiveAt: activationAt,
            activationAcceptedAt: activationAt,
            activationSequence: 3n,
          }),
        ],
      ]),
      new Map([
        ["inclusion", terms({ limit: 10n })],
        [
          "middle-inclusion",
          terms({
            id: "middle-inclusion",
            planVersionId: "middle-version",
            replacementPolicy: "continue",
            limit: 10n,
          }),
        ],
        [
          "future-inclusion",
          terms({ id: "future-inclusion", planVersionId: "future-version", limit: 10n }),
        ],
      ]),
      at(1),
      [source, middle, future],
    );
    assertConsumptionConflict(() =>
      prepareConsumption(evaluated.allocations, 2n, evaluated.unsafeSourceEntitlementIds),
    );
    assert.strictEqual(source.baseConsumed, 0n);
    assert.strictEqual(middle.baseConsumed, 0n);
  });

  // @lat: [[allowances#Quantity accounting]]
  // @lat: [[storage#Quantity bounds and verification]]
  it("checks totals above signed 64-bit and consumes a valid report amount exactly", () => {
    const limit = BigInt(Number.MAX_SAFE_INTEGER);
    // 1,024 maximum safe-integer allocations still fit signed 64-bit.
    const allocations = Array.from({ length: 1025 }, (_, index) => {
      const id = `allocation-${index}`;
      const allocation = allowanceAt(
        initialized({
          id,
          subscriptionId: id,
          productFeatureId: id,
          periodId: id,
          limit,
          baseConsumed: index === 0 ? 2n : 0n,
        }),
        assignment({ id, planVersionId: id }),
        terms({ id, planVersionId: id, limit }),
        at(1),
      );
      if (allocation?.kind !== "metered") throw new Error("Expected metered allowance");
      return allocation;
    });
    assert.deepStrictEqual(
      checkAllowance({ allocations, booleanAccess: false }, "metered", limit),
      { allowed: true, balance: { remaining: 1025n * limit - 2n } },
    );
    assert.deepStrictEqual(prepareConsumption(allocations, limit), {
      result: { success: true, consumed: limit },
      updates: [
        { entitlementId: "allocation-0", baseConsumed: limit },
        { entitlementId: "allocation-1", baseConsumed: 2n },
      ],
    });
    assert.strictEqual(allocations[0]!.entitlement.baseConsumed, 2n);
    assert.strictEqual(allocations[1]!.entitlement.baseConsumed, 0n);
    assert.deepStrictEqual(
      readReceiptResult({
        id: "receipt",
        customerId: "customer",
        attemptId: "attempt",
        featureId: "feature",
        amount: 80n,
        consumed: 80n,
        success: true,
        decidedAt: at(1),
        decisionSequence: 1n,
      }),
      { success: true, consumed: 80n },
    );
  });
});
