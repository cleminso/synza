import { Schema } from "effect";

import type { ResetInterval } from "#catalog/catalog.model.ts";
import { SynzaError } from "#error/synzaError.ts";
import { nonnegativeCounter } from "#jazz/quantity.ts";

import { accountingError, initialMeteredAllowance } from "./entitlement.model.ts";
import { AcceptedCoverageReadSchema } from "./entitlement.read.ts";
import type { Assignment, Entitlement, Inclusion } from "./entitlement.tables.ts";
import { boundaryAt, periodOrdinalAt } from "./renewal.model.ts";

const decodeCoverage = Schema.decodeUnknownSync(AcceptedCoverageReadSchema);
const isValidDate = Schema.is(Schema.Date);

export function currentAllowances(
  entitlements: readonly Entitlement[],
  assignments: ReadonlyMap<string, Assignment>,
  inclusions: ReadonlyMap<string, Inclusion>,
  asOf: Date,
  entitlementsBeforeReconciliation: readonly Entitlement[] = entitlements,
) {
  const allocations: MeteredAllowance[] = [];
  let booleanAccess = false;
  for (const row of entitlements) {
    const assignment = assignments.get(row.subscriptionId);
    const terms = inclusions.get(row.productFeatureId);
    if (assignment === undefined || terms === undefined) throw accountingError();
    const allowance = allowanceAt(row, assignment, terms, asOf);
    if (allowance?.kind === "boolean") booleanAccess = true;
    else if (allowance !== undefined) allocations.push(allowance);
  }
  // @lat: [[allowances#Consumption ordering]]
  allocations.sort(
    (a, b) =>
      a.resetAt.getTime() - b.resetAt.getTime() ||
      a.allocationAt.getTime() - b.allocationAt.getTime() ||
      (a.allocationId < b.allocationId ? -1 : a.allocationId > b.allocationId ? 1 : 0),
  );
  // @lat: [[storage#Report acceptance]]
  // A clock/state mismatch must not change consumption already copied by Continue.
  // This pass can initialize targets; only prior initialization proves an earlier copy.
  // Include zero-length intermediates excluded from usable allocations.
  const unsafeSourceEntitlementIds = new Set<string>();
  for (const target of entitlementsBeforeReconciliation) {
    if (!isMeteredEntitlement(target)) continue;
    const assignment = assignments.get(target.subscriptionId);
    const terms = inclusions.get(target.productFeatureId);
    if (
      assignment === undefined ||
      terms === undefined ||
      assignment.customerId !== target.customerId ||
      terms.planVersionId !== assignment.planVersionId ||
      terms.featureId !== target.featureId
    )
      throw accountingError();
    if (assignment.sourceAssignmentId === null || terms.replacementPolicy !== "continue") continue;
    for (const source of entitlements) {
      if (
        source.subscriptionId === assignment.sourceAssignmentId &&
        source.customerId === target.customerId &&
        source.featureId === target.featureId &&
        assignments.get(source.subscriptionId)?.phase === "ended"
      )
        unsafeSourceEntitlementIds.add(source.id);
    }
  }
  return { allocations, booleanAccess, unsafeSourceEntitlementIds };
}

function validDate(value: Date): Date {
  if (!isValidDate(value)) throw accountingError();
  return value;
}

// @lat: [[subscriptions#Late confirmation of existing coverage]]
// Coverage is half-open. A gap is not evidence for earning its reset allocation.
export function parseCoverage(value: unknown) {
  const intervals = decodeCoverage(value);
  let previousEnd = -Infinity;
  for (const interval of intervals) {
    const start = interval.startsAt.getTime();
    const end = interval.endsAt?.getTime() ?? Infinity;
    if (start < previousEnd || end <= start) throw accountingError();
    previousEnd = end;
  }
  return intervals;
}

// @lat: [[subscriptions#Accepted access]]
// New activation needs coverage at activation. Later expiry retains that history.
export function validateActivationCoverage(
  assignment: Assignment,
  coverage = parseCoverage(assignment.acceptedCoverage),
): void {
  const activationAt = assignment.effectiveAt;
  if (activationAt === null) throw accountingError();
  validDate(activationAt);
  if (
    !coverage.some(
      (interval) =>
        interval.startsAt <= activationAt &&
        (interval.endsAt === null || activationAt < interval.endsAt),
    )
  )
    throw accountingError();
}

export function eligibleAt(
  assignment: Assignment,
  at: Date,
  coverage = parseCoverage(assignment.acceptedCoverage),
): boolean {
  validDate(at);
  if (
    assignment.effectiveAt === null ||
    assignment.activationAcceptedAt === null ||
    assignment.activationSequence === null ||
    assignment.phase === "scheduled"
  )
    return false;
  validDate(assignment.effectiveAt);
  validDate(assignment.activationAcceptedAt);
  nonnegativeCounter(assignment.activationSequence);
  if (assignment.endedAt !== null) validDate(assignment.endedAt);
  if (assignment.endSequence !== null) nonnegativeCounter(assignment.endSequence);
  if (
    (assignment.phase === "ended" &&
      (assignment.endedAt === null || assignment.endSequence === null)) ||
    (assignment.endedAt !== null && assignment.endedAt < assignment.effectiveAt)
  )
    throw accountingError();
  if (at < assignment.effectiveAt || (assignment.endedAt !== null && at >= assignment.endedAt))
    return false;
  return coverage.some(
    (interval) => interval.startsAt <= at && (interval.endsAt === null || at < interval.endsAt),
  );
}

type MeteredEntitlement = Entitlement & {
  readonly limit: bigint;
  readonly baseConsumed: bigint;
  readonly anchorAt: Date;
  readonly periodId: string;
  readonly periodOrdinal: bigint;
};

function isMeteredEntitlement(row: Entitlement): row is MeteredEntitlement {
  return (
    row.limit !== null &&
    row.baseConsumed !== null &&
    row.anchorAt !== null &&
    row.periodId !== null &&
    row.periodOrdinal !== null
  );
}

function remaining(row: Entitlement): bigint {
  if (row.limit === null || row.baseConsumed === null) throw accountingError();
  nonnegativeCounter(row.limit);
  nonnegativeCounter(row.baseConsumed);
  return row.limit > row.baseConsumed ? row.limit - row.baseConsumed : 0n;
}

// Evaluation supplies the scoped, reconciled source; accounting checks continuation terms.
export type Predecessor = {
  readonly entitlement: Entitlement;
  readonly resetInterval: ResetInterval | null;
};

// @lat: [[allowances#Replacement policies]]
// Inherit the immediate predecessor's cumulative count once, never a sum of its chain.
export function reconcileEntitlementAccounting(
  original: Entitlement,
  assignment: Assignment,
  terms: Inclusion,
  options: {
    readonly asOf: Date;
    readonly predecessor?: Predecessor | undefined;
  },
): Entitlement {
  validDate(options.asOf);
  if (
    original.subscriptionId !== assignment.id ||
    original.customerId !== assignment.customerId ||
    original.productFeatureId !== terms.id ||
    terms.planVersionId !== assignment.planVersionId ||
    original.featureId !== terms.featureId
  )
    throw accountingError();
  const coverage = parseCoverage(assignment.acceptedCoverage);
  if (terms.limit === null) {
    if (
      terms.resetInterval !== null ||
      original.limit !== null ||
      original.baseConsumed !== null ||
      original.anchorAt !== null ||
      original.periodId !== null ||
      original.periodOrdinal !== null ||
      original.periodGranted
    )
      throw accountingError();
    return original;
  }
  nonnegativeCounter(terms.limit);
  if (terms.resetInterval === null) throw accountingError();
  const source = options.predecessor;
  // Check future Continue terms without allocating before accepted activation.
  if (
    terms.replacementPolicy === "continue" &&
    source !== undefined &&
    (source.resetInterval !== terms.resetInterval || source.entitlement.anchorAt === null)
  ) {
    throw new SynzaError({
      code: "INVALID_INPUT",
      message: "Incompatible allowance continuation.",
    });
  }
  if (
    assignment.effectiveAt === null ||
    assignment.activationAcceptedAt === null ||
    assignment.activationSequence === null ||
    assignment.phase === "scheduled" ||
    options.asOf < validDate(assignment.effectiveAt)
  )
    return original;
  nonnegativeCounter(assignment.activationSequence);
  let row = original;
  if (row.anchorAt === null && row.periodId === null) {
    validateActivationCoverage(assignment, coverage);
    if (
      row.limit !== null ||
      row.baseConsumed !== null ||
      row.periodOrdinal !== null ||
      row.periodGranted
    )
      throw accountingError();
    const initial = initialMeteredAllowance(
      terms.limit,
      assignment.effectiveAt,
      crypto.randomUUID(),
    );
    row = { ...row, ...initial };
    if (terms.replacementPolicy === "continue" && source !== undefined) {
      const predecessor = source.entitlement;
      if (!isMeteredEntitlement(predecessor)) throw accountingError();
      remaining(predecessor);
      const ordinal = nonnegativeCounter(
        periodOrdinalAt(predecessor.anchorAt, terms.resetInterval, assignment.effectiveAt),
      );
      if (predecessor.periodOrdinal > ordinal) throw accountingError();
      row = {
        ...row,
        anchorAt: predecessor.anchorAt,
        periodOrdinal: ordinal,
        periodId: predecessor.periodOrdinal === ordinal ? predecessor.periodId : initial.periodId,
        baseConsumed: predecessor.periodOrdinal === ordinal ? predecessor.baseConsumed : 0n,
      };
    }
  }
  if (!isMeteredEntitlement(row)) throw accountingError();
  validDate(row.anchorAt);
  nonnegativeCounter(row.periodOrdinal);
  remaining(row);
  const finalOrdinal = nonnegativeCounter(
    periodOrdinalAt(row.anchorAt, terms.resetInterval, options.asOf),
  );
  // @lat: [[subscriptions#Scheduled activation without grace]]
  // An ended source cannot earn at its cutoff, even when maintenance runs later.
  let dueOrdinal = finalOrdinal;
  if (assignment.endedAt !== null) {
    const cutoff = validDate(assignment.endedAt);
    if (cutoff <= row.anchorAt) return original;
    const cutoffOrdinal = periodOrdinalAt(row.anchorAt, terms.resetInterval, cutoff);
    const lastOrdinal =
      boundaryAt(row.anchorAt, terms.resetInterval, cutoffOrdinal).getTime() === cutoff.getTime()
        ? cutoffOrdinal - 1n
        : cutoffOrdinal;
    if (lastOrdinal < dueOrdinal) dueOrdinal = lastOrdinal;
  }
  // @lat: [[allowances#Renewal boundaries]]
  // Every reset replaces the prior balance. Only the final due period remains usable.
  if (dueOrdinal > row.periodOrdinal) {
    const granted = eligibleAt(
      assignment,
      boundaryAt(row.anchorAt, terms.resetInterval, dueOrdinal),
      coverage,
    );
    row = {
      ...row,
      limit: granted ? terms.limit : 0n,
      baseConsumed: 0n,
      periodOrdinal: dueOrdinal,
      periodId: crypto.randomUUID(),
      periodGranted: granted,
    };
  }
  // @lat: [[subscriptions#Late confirmation of existing coverage]]
  // Repair an unearned current period once. Exhaustion is not missing coverage.
  if (
    !row.periodGranted &&
    eligibleAt(
      assignment,
      boundaryAt(row.anchorAt!, terms.resetInterval, row.periodOrdinal!),
      coverage,
    )
  ) {
    row = { ...row, limit: terms.limit, periodGranted: true };
  }
  return row === original ? original : { ...row, updatedAt: options.asOf };
}

export type MeteredAllowance = {
  readonly kind: "metered";
  readonly entitlement: MeteredEntitlement;
  readonly remaining: bigint;
  readonly resetAt: Date;
  readonly allocationAt: Date;
  readonly allocationId: string;
};

// Only eligible, initialized metered state crosses this seam into consumption.
export function allowanceAt(
  row: Entitlement,
  assignment: Assignment,
  terms: Inclusion,
  at: Date,
): { readonly kind: "boolean" } | MeteredAllowance | undefined {
  if (!eligibleAt(assignment, at)) return undefined;
  if (terms.limit === null) return { kind: "boolean" };
  if (!isMeteredEntitlement(row) || terms.resetInterval === null) throw accountingError();
  // @lat: [[storage#Report acceptance]]
  // Current counters cannot satisfy an evaluation instant from an earlier period.
  if (row.periodOrdinal > periodOrdinalAt(row.anchorAt, terms.resetInterval, at)) {
    throw new SynzaError({
      code: "CONFLICT",
      message: "Allowance period advanced beyond the report decision instant.",
    });
  }
  return {
    kind: "metered",
    entitlement: row,
    remaining: remaining(row),
    resetAt: boundaryAt(
      row.anchorAt,
      terms.resetInterval,
      nonnegativeCounter(row.periodOrdinal + 1n),
    ),
    allocationAt: boundaryAt(row.anchorAt, terms.resetInterval, row.periodOrdinal),
    allocationId: row.periodId,
  };
}
