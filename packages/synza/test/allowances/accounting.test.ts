import { JazzError } from "jazz-tools/effect";
import { expect, it } from "vitest";

import {
  allowanceAt,
  boundaryAt,
  currentAllowances,
  decodeAllocation,
  prepareConsumption,
  reconcileEntitlementAccounting,
  mapAllowanceError,
} from "../../src/allowances/accounting.ts";
import type { Assignment, Entitlement, Inclusion } from "../../src/allowances/evaluate.ts";

const anchor = new Date("2024-01-31T00:00:00Z");
const assignment: Assignment = {
  id: "assignment",
  customerId: "customer",
  planVersionId: "version",
  sourceAssignmentId: null,
  effectiveAt: anchor,
  endedAt: null,
  coverageStartsAt: null,
  coverageEndsAt: null,
};
const terms: Inclusion = {
  id: "inclusion",
  planVersionId: "version",
  featureId: "feature",
  limit: 100n,
  resetInterval: "month",
};
const empty: Entitlement = {
  id: "allocation",
  customerId: "customer",
  subscriptionId: "assignment",
  productFeatureId: "inclusion",
  featureId: "feature",
  anchorAt: null,
  periodOrdinal: null,
  baseConsumed: null,
  periodGranted: false,
};

// @lat: [[allowances#Consumption ordering]]
it("deducts tied allowances by entitlement identity regardless of input order", () => {
  const rows = ["b", "a"].map((id) => ({
    ...empty,
    id,
    subscriptionId: id,
    productFeatureId: id,
    anchorAt: anchor,
    periodOrdinal: 0n,
    baseConsumed: 0n,
    periodGranted: true,
  }));
  const assignments = new Map(
    rows.map((row) => [row.id, { ...assignment, id: row.id, planVersionId: row.id }]),
  );
  const inclusions = new Map(
    rows.map((row) => [row.id, { ...terms, id: row.id, planVersionId: row.id }]),
  );
  for (const entitlements of [rows, [...rows].reverse()]) {
    const { allocations } = currentAllowances(entitlements, assignments, inclusions, anchor);
    expect(prepareConsumption(allocations, 150n)).toEqual({
      result: { success: true, consumed: 150n },
      updates: [
        { entitlementId: "a", baseConsumed: 100n },
        { entitlementId: "b", baseConsumed: 50n },
      ],
    });
  }
});

// @lat: [[allowances#Renewal boundaries]]
it("restores an unearned period once without moving its identity or accepted consumption", () => {
  const initialized = reconcileEntitlementAccounting(empty, assignment, terms, { asOf: anchor });
  const expired = { ...assignment, coverageEndsAt: new Date("2024-02-15T00:00:00Z") };
  const boundary = boundaryAt(anchor, "month", 1n);
  const unearned = reconcileEntitlementAccounting(initialized, expired, terms, { asOf: boundary });
  expect(decodeAllocation(unearned, terms)).toMatchObject({ kind: "metered", earning: "unearned" });
  const restoredAt = new Date("2024-03-10T00:00:00Z");
  const restored = { ...assignment, coverageStartsAt: restoredAt };
  const earned = reconcileEntitlementAccounting(unearned, restored, terms, { asOf: restoredAt });
  expect(earned.id).toBe(unearned.id);
  expect(earned.periodOrdinal).toBe(unearned.periodOrdinal);
  expect(earned.anchorAt).toEqual(anchor);
  expect(earned.periodGranted).toBe(true);
  const consumed = { ...earned, baseConsumed: 40n };
  const repeated = reconcileEntitlementAccounting(consumed, restored, terms, { asOf: restoredAt });
  expect(repeated).toBe(consumed);
  expect(allowanceAt(repeated, restored, terms, restoredAt)).toMatchObject({ remaining: 60n });
  expect(boundaryAt(anchor, "month", 2n)).toEqual(new Date("2024-03-31T00:00:00Z"));
});

it("classifies native storage evidence without treating arbitrary tags as storage failures", () => {
  expect(
    mapAllowanceError(
      new JazzError({
        operation: "serializableTransaction",
        cause: new Error("unknown"),
      }),
    ).code,
  ).toBe("OUTCOME_UNKNOWN");
  expect(mapAllowanceError({ _tag: "InvalidAllocation" }).code).toBe("INTERNAL_ERROR");
});

// @lat: [[allowances#Allocations and access]]
it("rejects partial allocation states instead of treating them as uninitialized", () => {
  expect(decodeAllocation(empty, terms)).toMatchObject({ kind: "uninitialized" });
  expect(() => decodeAllocation({ ...empty, baseConsumed: 0n }, terms)).toThrow("invalid");
  expect(() => decodeAllocation(empty, { ...terms, limit: null })).toThrow("invalid");
  expect(decodeAllocation(empty, { ...terms, limit: null, resetInterval: null })).toEqual({
    kind: "boolean",
  });
});
