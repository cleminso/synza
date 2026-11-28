import { Array, Option, Schema } from "effect";
import type { ResetInterval } from "../catalog/catalog.model.ts";
import { SynzaError } from "../error/synzaError.ts";
import type { AccountingEvent } from "../jazz/billing.payloads.ts";
import {
  AcceptedCoverageReadSchema,
  AccountingEventsReadSchema,
  CanonicalInstantSchema,
} from "./entitlement.read.ts";
import { accountingError, initialMeteredAllowance } from "./entitlement.model.ts";
import type { Assignment, Entitlement, Inclusion } from "./entitlement.tables.ts";
import { nonnegativeCounter } from "../jazz/quantity.ts";
import { boundaryAt, periodOrdinalAt } from "./renewal.model.ts";

const decodeCoverage = Schema.decodeUnknownSync(AcceptedCoverageReadSchema);
const decodeEvents = Schema.decodeUnknownSync(AccountingEventsReadSchema);
const instant = Schema.decodeUnknownSync(CanonicalInstantSchema);
const isValidDate = Schema.is(Schema.Date);

export function currentAllowances(
  entitlements: readonly Entitlement[],
  assignments: ReadonlyMap<string, Assignment>,
  inclusions: ReadonlyMap<string, Inclusion>,
  asOf: Date,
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
  return { allocations, booleanAccess };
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

export function accountingEvents(row: Entitlement): readonly AccountingEvent[] {
  return decodeEvents(row.accountingEvents);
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

type AllocationEvent = Extract<AccountingEvent, { readonly type: "allocation" }>;
type AllocationIdentity = Pick<AllocationEvent, "allocationId" | "originalBoundaryAt">;

function allocationIdentityFor(
  row: Entitlement,
  events = accountingEvents(row),
): AllocationIdentity {
  // Setup already owns this initial allocation. Recording evidence must not
  // turn an otherwise read-only check into a new business decision.
  if (
    events.length === 0 &&
    row.periodOrdinal === 0n &&
    row.periodId !== null &&
    row.anchorAt !== null
  ) {
    return {
      allocationId: row.periodId,
      originalBoundaryAt: validDate(row.anchorAt).toISOString(),
    };
  }
  const boundary = Option.getOrUndefined(
    Array.findLast(events, (event) => event.type === "boundary" && event.periodId === row.periodId),
  );
  if (boundary?.type !== "boundary") throw accountingError();
  const allocation = Option.getOrUndefined(
    Array.findLast(
      events,
      (event) =>
        event.type === "allocation" &&
        event.eventId === boundary.eventId &&
        event.originalBoundaryAt === boundary.boundaryAt,
    ),
  );
  if (allocation?.type !== "allocation") throw accountingError();
  return {
    allocationId: allocation.allocationId,
    originalBoundaryAt: allocation.originalBoundaryAt,
  };
}

// Each effect replaces available units, so it discards the full previous balance.
function allocationEffect(
  eventId: string,
  allocation: AllocationIdentity,
  before: bigint,
  allocated: bigint,
): AllocationEvent {
  return {
    type: "allocation",
    eventId,
    allocationId: allocation.allocationId,
    originalBoundaryAt: allocation.originalBoundaryAt,
    before: before.toString(),
    discardedByReplace: before.toString(),
    allocated: allocated.toString(),
  };
}

function boundaryEvents(options: {
  readonly productFeatureId: string;
  readonly previousLimit: bigint;
  readonly previousBaseConsumed: bigint;
  readonly ordinal: bigint;
  readonly at: Date;
  readonly sequence: bigint;
  readonly periodId: string;
  readonly allocationId: string;
  readonly before: bigint;
  readonly allocated: bigint;
  readonly previousAllocation?: AllocationIdentity | undefined;
}): AccountingEvent[] {
  const { ordinal, at, sequence, periodId, allocationId, before, allocated, previousAllocation } =
    options;
  nonnegativeCounter(sequence);
  const eventId = crypto.randomUUID();
  const boundaryAt = at.toISOString();
  const events: AccountingEvent[] = [
    {
      type: "boundary",
      eventId,
      boundaryAt,
      periodId,
      periodOrdinal: ordinal.toString(),
      productFeatureId: options.productFeatureId,
      decisionSequence: sequence.toString(),
      previousLimit: options.previousLimit.toString(),
      previousBaseConsumed: options.previousBaseConsumed.toString(),
    },
  ];
  if (
    previousAllocation !== undefined &&
    previousAllocation.allocationId !== allocationId &&
    before > 0n
  ) {
    events.push(allocationEffect(eventId, previousAllocation, before, 0n));
  }
  events.push(
    allocationEffect(
      eventId,
      { allocationId, originalBoundaryAt: boundaryAt },
      previousAllocation?.allocationId === allocationId ? before : 0n,
      allocated,
    ),
  );
  return events;
}

// Evaluation supplies the scoped, reconciled source; accounting checks continuation terms.
export type Predecessor = {
  readonly entitlement: Entitlement;
  readonly resetInterval: ResetInterval | null;
};

// @lat: [[allowances#Replacement policies]]
// The predecessor is the immediate source only. Its cumulative count is inherited once.
// IDs are supplied by the existing rows or generated only for newly earned allocations.
export function reconcileEntitlementAccounting(
  original: Entitlement,
  assignment: Assignment,
  terms: Inclusion,
  options: {
    readonly asOf: Date;
    readonly sequence: bigint;
    readonly predecessor?: Predecessor | undefined;
  },
  originalEvents: readonly AccountingEvent[],
): {
  readonly entitlement: Entitlement;
  readonly sourceCorrection?: Entitlement;
} {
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
      originalEvents.length !== 0
    )
      throw accountingError();
    return { entitlement: original };
  }
  nonnegativeCounter(terms.limit);
  if (terms.resetInterval === null) throw accountingError();
  const source = options.predecessor;
  // Validate the same continuation contract at acceptance, even when activation
  // is future-effective. The temporal guard below still prevents allocation.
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
    return { entitlement: original };
  nonnegativeCounter(assignment.activationSequence);
  let row = original;
  let events = [...originalEvents];
  let sourceCorrection: Entitlement | undefined;
  const initializedBySetup =
    events.length === 0 &&
    assignment.sourceAssignmentId === null &&
    original.anchorAt !== null &&
    original.periodId !== null &&
    original.periodOrdinal === 0n &&
    original.limit === terms.limit &&
    original.baseConsumed !== null &&
    original.anchorAt.getTime() === assignment.effectiveAt.getTime();
  if (events.length === 0 && !initializedBySetup) {
    validateActivationCoverage(assignment, coverage);
    const initial = initialMeteredAllowance(
      terms.limit,
      assignment.effectiveAt,
      original.periodId ?? crypto.randomUUID(),
    );
    let anchor = initial.anchorAt;
    let ordinal = initial.periodOrdinal;
    let consumed = original.baseConsumed ?? initial.baseConsumed;
    let periodId = initial.periodId;
    let allocationId = periodId;
    let sourceAllocation: AllocationIdentity | undefined;
    if (terms.replacementPolicy === "continue" && source !== undefined) {
      anchor = source.entitlement.anchorAt!;
      ordinal = nonnegativeCounter(
        periodOrdinalAt(anchor, terms.resetInterval, assignment.effectiveAt),
      );
      const sourceRow = source.entitlement;
      const sourceEvents = accountingEvents(sourceRow);
      sourceAllocation = allocationIdentityFor(sourceRow, sourceEvents);
      if (sourceRow.periodOrdinal !== null && sourceRow.periodOrdinal > ordinal)
        throw accountingError();
      consumed = sourceRow.periodOrdinal === ordinal ? (sourceRow.baseConsumed ?? 0n) : 0n;
      if (sourceRow.periodOrdinal === ordinal) {
        if (sourceRow.periodId === null) throw accountingError();
        periodId = sourceRow.periodId;
        allocationId = sourceAllocation.allocationId;
      } else {
        periodId = crypto.randomUUID();
        allocationId = periodId;
      }
      // @lat: [[allowances#Renewal boundaries]]
      // Keep the source event and its deductions. Append the target-ownership correction.
      const shared = sourceEvents.find(
        (event) =>
          event.type === "boundary" && event.boundaryAt === assignment.effectiveAt?.toISOString(),
      );
      if (
        shared?.type === "boundary" &&
        !sourceEvents.some(
          (event) =>
            event.type === "correction" &&
            event.correctsEventId === shared.eventId &&
            event.replacementAssignmentId === assignment.id,
        )
      ) {
        const correctionId = crypto.randomUUID();
        const sourceRemaining = remaining(sourceRow);
        sourceCorrection = {
          ...sourceRow,
          accountingEvents: [
            ...sourceEvents,
            {
              type: "correction",
              eventId: correctionId,
              boundaryAt: shared.boundaryAt,
              correctsEventId: shared.eventId,
              replacementAssignmentId: assignment.id,
              decisionSequence: assignment.activationSequence.toString(),
            },
            allocationEffect(
              correctionId,
              { allocationId, originalBoundaryAt: shared.boundaryAt },
              sourceRemaining,
              0n,
            ),
          ] satisfies readonly AccountingEvent[],
          updatedAt: options.asOf,
        };
      }
    } else if (original.anchorAt !== null && original.anchorAt.getTime() !== anchor.getTime()) {
      throw accountingError();
    }
    nonnegativeCounter(consumed);
    const at = boundaryAt(anchor, terms.resetInterval, ordinal);
    const before =
      source !== undefined &&
      sourceCorrection === undefined &&
      terms.replacementPolicy === "continue"
        ? remaining(source.entitlement)
        : 0n;
    const initialLimit = eligibleAt(assignment, assignment.effectiveAt, coverage)
      ? terms.limit
      : 0n;
    events = boundaryEvents({
      productFeatureId: terms.id,
      previousLimit: source?.entitlement.limit ?? 0n,
      // The expired source period and the target's new period have different counts.
      previousBaseConsumed: source?.entitlement.baseConsumed ?? 0n,
      ordinal,
      at,
      sequence: assignment.activationSequence,
      periodId,
      allocationId,
      before,
      allocated: initialLimit > consumed ? initialLimit - consumed : 0n,
      previousAllocation: sourceAllocation,
    });
    row = {
      ...original,
      anchorAt: anchor,
      periodOrdinal: ordinal,
      periodId,
      predecessorEntitlementId:
        source !== undefined && terms.replacementPolicy === "continue"
          ? source.entitlement.id
          : null,
      limit: initialLimit,
      baseConsumed: consumed,
    };
  }
  if (!isMeteredEntitlement(row)) throw accountingError();
  validDate(row.anchorAt);
  nonnegativeCounter(row.periodOrdinal);
  remaining(row);
  const anchorAt = row.anchorAt;
  const currentOrdinal = row.periodOrdinal;
  const activationOrdinal = periodOrdinalAt(anchorAt, terms.resetInterval, assignment.effectiveAt);
  // @lat: [[subscriptions#Late confirmation of existing coverage]]
  // A zero allocation can later gain verified coverage. Append its earning and
  // expiry effects; do not rewrite evidence or any accepted report deduction.
  // Repair only the original boundaries, not the evidence appended during this pass.
  for (const event of events.filter((entry) => entry.type === "boundary")) {
    if (
      event.productFeatureId !== terms.id ||
      !eligibleAt(assignment, instant(event.boundaryAt), coverage)
    )
      continue;
    if (row.predecessorEntitlementId !== null && BigInt(event.periodOrdinal) === activationOrdinal)
      // Initialization already accounts for inherited consumption, including exhaustion.
      // A later reset can share its business sequence, but never its period ordinal.
      continue;
    const allocations = events.filter(
      (entry): entry is AllocationEvent =>
        entry.type === "allocation" &&
        entry.eventId === event.eventId &&
        entry.originalBoundaryAt === event.boundaryAt,
    );
    if (allocations.some((entry) => BigInt(entry.allocated) > 0n) || terms.limit === 0n) continue;
    const allocation = allocations[0];
    if (allocation === undefined) throw accountingError();
    const ordinal = BigInt(event.periodOrdinal);
    const additions = [allocationEffect(event.eventId, allocation, 0n, terms.limit)];
    if (ordinal < currentOrdinal) {
      const expiryAt = boundaryAt(anchorAt, terms.resetInterval, ordinal + 1n);
      const expiry = events.find(
        (entry) => entry.type === "boundary" && entry.boundaryAt === expiryAt.toISOString(),
      );
      if (expiry === undefined) throw accountingError();
      additions.push(allocationEffect(expiry.eventId, allocation, terms.limit, 0n));
    }
    events.push(...additions);
    row = {
      ...row,
      limit: ordinal === currentOrdinal ? terms.limit : row.limit,
    };
    nonnegativeCounter(options.sequence);
  }
  // @lat: [[subscriptions#Scheduled activation without grace]]
  // Ended history is retained. No boundary at or after its cutoff can earn source units.
  const finalOrdinal = nonnegativeCounter(
    periodOrdinalAt(anchorAt, terms.resetInterval, options.asOf),
  );
  let currentAllocation: AllocationIdentity | undefined;
  for (let ordinal = currentOrdinal + 1n; ordinal <= finalOrdinal; ordinal += 1n) {
    const at = boundaryAt(anchorAt, terms.resetInterval, ordinal);
    if (assignment.endedAt !== null && at >= validDate(assignment.endedAt)) break;
    const limit = eligibleAt(assignment, at, coverage) ? terms.limit : 0n;
    const periodId = crypto.randomUUID();
    events.push(
      ...boundaryEvents({
        productFeatureId: terms.id,
        previousLimit: row.limit ?? 0n,
        previousBaseConsumed: row.baseConsumed ?? 0n,
        ordinal,
        at,
        sequence: options.sequence,
        periodId,
        allocationId: periodId,
        before: remaining(row),
        allocated: limit,
        previousAllocation: currentAllocation ?? allocationIdentityFor(row, events),
      }),
    );
    currentAllocation = { allocationId: periodId, originalBoundaryAt: at.toISOString() };
    row = {
      ...row,
      limit,
      baseConsumed: 0n,
      periodOrdinal: ordinal,
      periodId,
    };
  }
  return {
    entitlement:
      row === original ? original : { ...row, accountingEvents: events, updatedAt: options.asOf },
    ...(sourceCorrection === undefined ? {} : { sourceCorrection }),
  };
}

export type MeteredAllowance = {
  readonly kind: "metered";
  readonly entitlement: MeteredEntitlement;
  readonly remaining: bigint;
  readonly resetAt: Date;
  readonly allocationAt: Date;
  readonly allocationId: string;
};

// Persisted rows can be Boolean or awaiting initialization. Only an eligible,
// initialized metered allocation crosses this seam into consumption.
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
  // Renewal can commit before a retained-time retry. Current counters cannot
  // recover the earlier period, and its decision cannot consume a future allocation.
  if (row.periodOrdinal > periodOrdinalAt(row.anchorAt, terms.resetInterval, at)) {
    throw new SynzaError({
      code: "CONFLICT",
      message: "Allowance period advanced beyond the report decision instant.",
    });
  }
  const allocation = allocationIdentityFor(row);
  return {
    kind: "metered",
    entitlement: row,
    remaining: remaining(row),
    resetAt: boundaryAt(
      row.anchorAt,
      terms.resetInterval,
      nonnegativeCounter(row.periodOrdinal + 1n),
    ),
    allocationAt: instant(allocation.originalBoundaryAt),
    allocationId: allocation.allocationId,
  };
}
