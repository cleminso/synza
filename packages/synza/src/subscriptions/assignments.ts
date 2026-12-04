import { Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import { validateActivationCoverage } from "#allowances/accounting.ts";
import { reconcileAssignmentAllowances } from "#allowances/evaluate.ts";
import type { Assignment, AssignmentAllowanceTables } from "#allowances/evaluate.ts";
import type { CustomerTables } from "#customers/profile.ts";
import { SynzaError } from "#errors/synzaError.ts";

import { selectPaidPurchaseTransition } from "./selection.ts";

// @lat: [[subscriptions#Scheduled activation]]
// Occupancy is separate from coverage. Expiry does not release an assignment.
/** Throws SynzaError on invalid stored evidence; Effect callers must use Effect.try. */
export function assignmentStateAt(
  assignment: {
    readonly effectiveAt: Date | null;
    readonly endedAt: Date | null;
  },
  now: Date,
): "current" | "future" | "ended" {
  const { effectiveAt, endedAt } = assignment;
  const invalid = () =>
    new SynzaError({
      code: "INTERNAL_ERROR",
      message: "Stored assignment lifecycle is invalid.",
    });
  try {
    if (
      ![now, effectiveAt, endedAt].every((date) => date === null || Number.isFinite(date.getTime()))
    )
      throw invalid();
  } catch {
    throw invalid();
  }
  if (effectiveAt === null) return endedAt === null ? "future" : "ended";
  if (endedAt !== null && endedAt < effectiveAt) throw invalid();
  if (endedAt !== null && (endedAt <= effectiveAt || endedAt <= now)) return "ended";
  if (effectiveAt > now) return "future";
  return "current";
}

const readAssignmentState = (assignment: Assignment, now: Date) =>
  Effect.try({
    try: () => {
      const state = assignmentStateAt(assignment, now);
      if (assignment.effectiveAt !== null) validateActivationCoverage(assignment);
      return state;
    },
    catch: (error) =>
      error instanceof SynzaError
        ? error
        : new SynzaError({
            code: "INTERNAL_ERROR",
            message: "Stored assignment lifecycle is invalid.",
          }),
  });

export type AssignmentTables = AssignmentAllowanceTables & Pick<CustomerTables, "synza_products">;

export type SubscriptionTables = Omit<AssignmentTables, "synza_subscriptions"> & {
  readonly synza_subscriptions: TableProxy<
    Assignment & { readonly scheduledFor: Date | null },
    unknown
  > & {
    where(
      filter: { id: string } | { customerId: string },
    ): QueryBuilder<Assignment & { readonly scheduledFor: Date | null }>;
  };
};

type ActivationInput = {
  readonly customerRowId: string;
  readonly planVersionId: string;
  readonly sourceAssignmentId: string | null;
  readonly now: Date;
};

export type VerifiedAssignmentCoverage = {
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly verifiedAt: Date;
};

export type VerifiedSourceCancellation = {
  readonly assignmentId: string;
  readonly endsAt: Date;
  readonly verifiedAt: Date;
};

// @lat: [[subscriptions#Late confirmation of existing coverage]]
// Settlement can remain financial history. Current applied terms are a separate
// claim; only a current interval can extend or restore assignment access.
export function assignmentCoverageChangeAt(
  assignment: Pick<Assignment, "effectiveAt" | "endedAt" | "coverageEndsAt">,
  coverage: VerifiedAssignmentCoverage,
  now: Date,
): "unchanged" | "extend" | "restore" {
  const state = assignmentStateAt(assignment, now);
  if (
    ![coverage.startsAt, coverage.endsAt, coverage.verifiedAt].every((at) =>
      Number.isFinite(at.getTime()),
    ) ||
    coverage.startsAt >= coverage.endsAt ||
    coverage.verifiedAt > now
  ) {
    throw new SynzaError({
      code: "OUTCOME_UNKNOWN",
      message: "Verified coverage evidence is invalid.",
    });
  }
  if (state !== "current" || assignment.coverageEndsAt === null) return "unchanged";
  if (!Number.isFinite(assignment.coverageEndsAt.getTime())) {
    throw new SynzaError({
      code: "INTERNAL_ERROR",
      message: "Stored assignment coverage is invalid.",
    });
  }
  const endsAt =
    assignment.endedAt !== null && assignment.endedAt < coverage.endsAt
      ? assignment.endedAt
      : coverage.endsAt;
  if (coverage.startsAt > now || endsAt <= now || endsAt <= assignment.coverageEndsAt)
    return "unchanged";
  return assignment.coverageEndsAt <= now ? "restore" : "extend";
}

/** Stage Free activation in the caller's transaction. */
export const activateFreeAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  options: ActivationInput,
) {
  return yield* activateAssignment(tx, tables, options, null);
});

// @lat: [[provider#Verification and uncertain outcomes]]
// The integration owns terms/settlement verification. This helper accepts
// finite coverage with assignment writes; it does not store financial evidence.
export const activatePaidAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  options: ActivationInput & {
    readonly verifiedCoverage: VerifiedAssignmentCoverage;
    readonly verifiedSourceCancellation?: VerifiedSourceCancellation | undefined;
    readonly replacementTiming?: "immediate" | "periodEnd" | null | undefined;
  },
) {
  return yield* activateAssignment(
    tx,
    tables,
    options,
    options.verifiedCoverage,
    undefined,
    options.verifiedSourceCancellation,
    options.replacementTiming,
  );
});

// @lat: [[subscriptions#Accepted access]]
const activateAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  options: ActivationInput,
  coverage: VerifiedAssignmentCoverage | null,
  scheduled?: {
    readonly assignmentId: string;
    readonly effectiveAt: Date;
    readonly scheduledFor: Date;
  },
  sourceCancellation?: VerifiedSourceCancellation,
  capturedTiming?: "immediate" | "periodEnd" | null,
) {
  const effectiveAt = scheduled?.effectiveAt ?? options.now;
  if (!Number.isFinite(options.now.getTime()) || !Number.isFinite(effectiveAt.getTime())) {
    return yield* Effect.fail(
      new SynzaError({ code: "INVALID_INPUT", message: "Invalid activation instant." }),
    );
  }
  const customers = yield* tx.all(tables.synza_customers.where({ id: options.customerRowId }));
  const customer = customers[0];
  if (customers.length !== 1 || !customer || customer.removalId !== null) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer lifecycle state changed." }),
    );
  }
  const versions = yield* tx.all(tables.synza_products);
  const target = versions.find((row) => row.id === options.planVersionId);
  if (
    !target ||
    (target.amountMinor === null) !== (coverage === null) ||
    target.publishedAt === null
  ) {
    return yield* Effect.fail(
      new SynzaError({
        code: "SERVICE_UNAVAILABLE",
        message: "Assignment activation is unavailable.",
      }),
    );
  }
  if (
    coverage !== null &&
    (!Number.isFinite(coverage.startsAt.getTime()) ||
      !Number.isFinite(coverage.endsAt.getTime()) ||
      !Number.isFinite(coverage.verifiedAt.getTime()) ||
      coverage.startsAt > effectiveAt ||
      coverage.endsAt <= effectiveAt ||
      coverage.verifiedAt > options.now)
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "OUTCOME_UNKNOWN", message: "Verified coverage is not current." }),
    );
  }
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ customerId: customer.id }));
  const states = yield* Effect.forEach(assignments, (row) => readAssignmentState(row, options.now));
  // @lat: [[subscriptions#Assignment identity]]
  // An accepted successor keeps its predecessor even after ending. Only a
  // retired target with no eligible interval permits another successor.
  if (
    options.sourceAssignmentId !== null &&
    assignments.some(
      (row) =>
        row.id !== scheduled?.assignmentId &&
        row.sourceAssignmentId === options.sourceAssignmentId &&
        row.effectiveAt !== null &&
        row.endedAt?.getTime() !== row.effectiveAt.getTime(),
    )
  ) {
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "The source already has an accepted successor.",
      }),
    );
  }
  if (
    assignments.some((row, index) => {
      if (
        states[index] === "ended" ||
        row.id === options.sourceAssignmentId ||
        row.id === scheduled?.assignmentId
      )
        return false;
      const version = versions.find((item) => item.id === row.planVersionId);
      return (
        version?.planId === target.planId ||
        (target.groupId !== null && version?.groupId === target.groupId)
      );
    })
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The target assignment slot is occupied." }),
    );
  }
  let sourceAlreadyEnded = false;
  if (options.sourceAssignmentId !== null) {
    const sources = yield* tx.all(
      tables.synza_subscriptions.where({ id: options.sourceAssignmentId }),
    );
    const source = sources[0];
    const sourceVersion = versions.find((row) => row.id === source?.planVersionId);
    if (
      sources.length !== 1 ||
      !source ||
      source.customerId !== customer.id ||
      source.effectiveAt === null ||
      source.effectiveAt > options.now ||
      !sourceVersion ||
      (sourceVersion.amountMinor !== null && coverage === null && scheduled === undefined) ||
      sourceVersion.planId === target.planId ||
      target.groupId === null ||
      sourceVersion.groupId !== target.groupId
    ) {
      return yield* Effect.fail(
        new SynzaError({ code: "CONFLICT", message: "The captured source cannot be replaced." }),
      );
    }
    const cancellationValid =
      sourceCancellation !== undefined &&
      sourceCancellation.assignmentId === source.id &&
      Number.isFinite(sourceCancellation.endsAt.getTime()) &&
      Number.isFinite(sourceCancellation.verifiedAt.getTime()) &&
      sourceCancellation.verifiedAt <= options.now &&
      sourceCancellation.endsAt > source.effectiveAt;
    const endedSource = source.endedAt !== null && source.endedAt <= effectiveAt;
    // @lat: [[subscriptions#Cross-currency replacement]]
    // Retained admission can finish after verified source termination. Exact
    // cutoff evidence is required; ordinary selection cannot adopt ended history.
    const endedCrossSource =
      endedSource &&
      scheduled === undefined &&
      coverage !== null &&
      sourceVersion.amountMinor !== null &&
      target.amountMinor !== null &&
      sourceVersion.currency !== null &&
      target.currency !== null &&
      sourceVersion.currency !== target.currency &&
      cancellationValid &&
      sourceCancellation.endsAt.getTime() === source.endedAt?.getTime();
    // @lat: [[subscriptions#Scheduled activation]]
    // A source termination can arrive before target acceptance. The retained
    // schedule, not a later activation instant, proves the original cutoff.
    const endedScheduledSource =
      endedSource &&
      sourceVersion.amountMinor !== null &&
      scheduled !== undefined &&
      source.endedAt?.getTime() === scheduled.scheduledFor.getTime();
    if (source.endedAt !== null && !endedCrossSource && !endedScheduledSource) {
      return yield* Effect.fail(
        new SynzaError({ code: "CONFLICT", message: "The captured source cannot be replaced." }),
      );
    }
    sourceAlreadyEnded = endedCrossSource || endedScheduledSource;
    if (sourceVersion.amountMinor !== null && scheduled === undefined) {
      const transition = selectPaidPurchaseTransition(sourceVersion, target, false, capturedTiming);
      if (
        transition === "crossCurrency"
          ? !cancellationValid
          : capturedTiming !== "immediate" || transition !== "upgrade"
      ) {
        return yield* Effect.fail(
          new SynzaError({
            code: "CONFLICT",
            message: "Paid replacement requires verified transition terms.",
          }),
        );
      }
    }
    // @lat: [[allowances#Safety requirements]]
    // Preserve verified coverage history. endedAt cuts eligibility, including
    // replacement at the source's activation instant; no empty interval is needed.
    if (!sourceAlreadyEnded) {
      yield* tx.update(tables.synza_subscriptions, source.id, {
        endedAt: effectiveAt,
      });
    }
  }
  const fields = {
    customerId: customer.id,
    planVersionId: target.id,
    sourceAssignmentId: options.sourceAssignmentId,
    effectiveAt,
    coverageEndsAt: coverage?.endsAt ?? null,
  };
  let assignmentId: string;
  if (scheduled === undefined) {
    assignmentId = (yield* tx.insert(tables.synza_subscriptions, fields)).id;
  } else {
    assignmentId = scheduled.assignmentId;
    yield* tx.update(tables.synza_subscriptions, assignmentId, fields);
  }
  yield* reconcileAssignmentAllowances(tx, tables, {
    assignmentId,
    asOf: options.now,
  });
  return assignmentId;
});

const requireAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  customerRowId: string,
  assignmentId: string,
) {
  const customers = yield* tx.all(tables.synza_customers.where({ id: customerRowId }));
  const customer = customers[0];
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ id: assignmentId }));
  const assignment = assignments[0];
  if (
    customers.length !== 1 ||
    !customer ||
    customer.removalId !== null ||
    assignments.length !== 1 ||
    !assignment ||
    assignment.customerId !== customer.id
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Assignment lifecycle state changed." }),
    );
  }
  return { customer, assignment };
});

// @lat: [[subscriptions#Scheduled activation]]
// The integration verifies future intent and its billing boundary before this
// call. Coverage expiry does not release occupancy or prove that boundary.
// Purchase admission and provider-operation correlation share this transaction.
export const scheduleAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionTables,
  options: ActivationInput & {
    readonly scheduledFor: Date;
    readonly replacementTiming?: "immediate" | "periodEnd" | null | undefined;
  },
) {
  if (
    options.sourceAssignmentId === null ||
    !Number.isFinite(options.now.getTime()) ||
    !Number.isFinite(options.scheduledFor.getTime()) ||
    options.scheduledFor <= options.now
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "INVALID_INPUT", message: "Invalid scheduled boundary." }),
    );
  }
  const { assignment: source } = yield* requireAssignment(
    tx,
    tables,
    options.customerRowId,
    options.sourceAssignmentId,
  );
  const versions = yield* tx.all(tables.synza_products);
  const target = versions.find((row) => row.id === options.planVersionId);
  const sourceVersion = versions.find((row) => row.id === source.planVersionId);
  const transition =
    sourceVersion && target
      ? selectPaidPurchaseTransition(sourceVersion, target, false, options.replacementTiming)
      : undefined;
  if (
    source.effectiveAt === null ||
    source.effectiveAt > options.now ||
    source.endedAt !== null ||
    !sourceVersion ||
    sourceVersion.amountMinor === null ||
    !target ||
    target.publishedAt === null ||
    target.planId === sourceVersion.planId ||
    target.groupId === null ||
    target.groupId !== sourceVersion.groupId ||
    (transition !== "free" && transition !== "schedule")
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The captured source cannot be scheduled." }),
    );
  }
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: options.customerRowId }),
  );
  const states = yield* Effect.forEach(assignments, (row) => readAssignmentState(row, options.now));
  if (
    assignments.some(
      (row, index) => states[index] === "future" && row.sourceAssignmentId === source.id,
    )
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "A replacement is already scheduled." }),
    );
  }
  return (yield* tx.insert(tables.synza_subscriptions, {
    customerId: options.customerRowId,
    planVersionId: target.id,
    sourceAssignmentId: source.id,
    scheduledFor: options.scheduledFor,
  })).id;
});

// @lat: [[subscriptions#Scheduled activation]]
// A verified target can be accepted early, but eligibility and allocation
// earning still start at the boundary. Reentry retains the first effective time.
export const activateScheduledAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionTables,
  options: {
    readonly customerRowId: string;
    readonly assignmentId: string;
    readonly now: Date;
    readonly verifiedCoverage: VerifiedAssignmentCoverage | null;
  },
) {
  const { assignment } = yield* requireAssignment(
    tx,
    tables,
    options.customerRowId,
    options.assignmentId,
  );
  // A cleared future target retains its historical activation facts. An
  // unactivated retired schedule also replays without becoming assigned.
  yield* readAssignmentState(assignment, options.now);
  if (assignment.effectiveAt !== null || assignment.endedAt !== null) return assignment.id;
  const rows = yield* tx.all(tables.synza_subscriptions.where({ id: assignment.id }));
  const scheduled = rows[0];
  if (
    assignment.sourceAssignmentId === null ||
    !scheduled?.scheduledFor ||
    !Number.isFinite(scheduled.scheduledFor.getTime())
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Assignment is not scheduled." }),
    );
  }
  const effectiveAt = new Date(Math.max(scheduled.scheduledFor.getTime(), options.now.getTime()));
  return yield* activateAssignment(
    tx,
    tables,
    {
      customerRowId: options.customerRowId,
      planVersionId: assignment.planVersionId,
      sourceAssignmentId: assignment.sourceAssignmentId,
      now: options.now,
    },
    options.verifiedCoverage,
    { assignmentId: assignment.id, effectiveAt, scheduledFor: scheduled.scheduledFor },
  );
});

// @lat: [[subscriptions#Prospective coverage restoration]]
// The caller verifies scoped current applied terms. Paid service must cover
// acceptance; historical evidence never bridges an uncovered gap.
export const acceptAssignmentCoverage = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  options: {
    readonly customerRowId: string;
    readonly assignmentId: string;
    readonly now: Date;
    readonly verifiedCoverage: VerifiedAssignmentCoverage;
  },
) {
  const { assignment } = yield* requireAssignment(
    tx,
    tables,
    options.customerRowId,
    options.assignmentId,
  );
  const proof = options.verifiedCoverage;
  const state = yield* readAssignmentState(assignment, options.now);
  if (
    state !== "current" ||
    assignment.coverageEndsAt === null ||
    ![options.now, proof.startsAt, proof.endsAt, proof.verifiedAt].every((date) =>
      Number.isFinite(date.getTime()),
    ) ||
    proof.verifiedAt > options.now ||
    proof.startsAt >= proof.endsAt
  ) {
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Coverage does not apply to the current assignment.",
      }),
    );
  }
  const coverageEnd =
    assignment.endedAt !== null && assignment.endedAt < proof.endsAt
      ? assignment.endedAt
      : proof.endsAt;
  if (coverageEnd <= assignment.coverageEndsAt) return assignment.id;
  if (proof.startsAt > options.now || coverageEnd <= options.now) {
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Verified coverage is not current.",
      }),
    );
  }
  const restoring = assignment.coverageEndsAt <= options.now;
  // Settle the old segment before changing coverage. Otherwise an earned
  // period can appear unearned and restore consumed or expired units.
  yield* reconcileAssignmentAllowances(tx, tables, {
    assignmentId: assignment.id,
    asOf: options.now,
  });
  yield* tx.update(tables.synza_subscriptions, assignment.id, {
    ...(restoring ? { coverageStartsAt: options.now } : {}),
    coverageEndsAt: coverageEnd,
  });
  yield* reconcileAssignmentAllowances(tx, tables, {
    assignmentId: assignment.id,
    asOf: options.now,
  });
  return assignment.id;
});

// @lat: [[subscriptions#Same-Plan resume]]
// Provider clearance is verified by the caller. Restore only the cutoff linked
// to this future target; preserve coverage, allocations, and activation history.
export const clearFutureAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionTables,
  options: {
    readonly customerRowId: string;
    readonly sourceAssignmentId: string;
    readonly futureAssignmentId: string;
    readonly now: Date;
  },
) {
  const { customer, assignment: source } = yield* requireAssignment(
    tx,
    tables,
    options.customerRowId,
    options.sourceAssignmentId,
  );
  const targets = yield* tx.all(
    tables.synza_subscriptions.where({ id: options.futureAssignmentId }),
  );
  const target = targets[0];
  const sourceState = yield* readAssignmentState(source, options.now);
  if (
    targets.length !== 1 ||
    !target ||
    target.customerId !== customer.id ||
    target.sourceAssignmentId !== source.id ||
    source.effectiveAt === null ||
    sourceState !== "current"
  ) {
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "The captured future assignment cannot be cleared.",
      }),
    );
  }
  const targetState = yield* readAssignmentState(target, options.now);
  const retired =
    target.endedAt !== null &&
    (target.effectiveAt === null || target.endedAt?.getTime() === target.effectiveAt.getTime());
  if (retired && source.endedAt === null) {
    return source.id;
  }
  const unactivated = target.effectiveAt === null && target.endedAt === null;
  const acceptedFuture = target.effectiveAt !== null && target.endedAt === null;
  if (
    targetState !== "future" ||
    (!unactivated && !acceptedFuture) ||
    (unactivated
      ? target.scheduledFor === null ||
        !Number.isFinite(target.scheduledFor.getTime()) ||
        target.scheduledFor <= source.effectiveAt ||
        source.endedAt !== null
      : source.endedAt?.getTime() !== target.effectiveAt?.getTime())
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Future assignment linkage changed." }),
    );
  }
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ customerId: customer.id }));
  const states = yield* Effect.forEach(assignments, (row) => readAssignmentState(row, options.now));
  if (
    assignments.some(
      (row, index) =>
        row.id !== target.id &&
        row.sourceAssignmentId === source.id &&
        (states[index] === "future" ||
          (row.effectiveAt !== null && row.endedAt?.getTime() !== row.effectiveAt.getTime())),
    )
  ) {
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Another future assignment occupies this source.",
      }),
    );
  }
  if (acceptedFuture) {
    yield* tx.update(tables.synza_subscriptions, source.id, {
      endedAt: null,
    });
  }
  yield* tx.update(tables.synza_subscriptions, target.id, {
    endedAt: target.effectiveAt ?? options.now,
  });
  return source.id;
});

// @lat: [[subscriptions#External schedule closure]]
// The caller verifies closure. Retirement must not restore or otherwise change
// the source, which may already have terminated.
export const retireScheduledAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  options: {
    readonly customerRowId: string;
    readonly assignmentId: string;
    readonly now: Date;
  },
) {
  const { assignment } = yield* requireAssignment(
    tx,
    tables,
    options.customerRowId,
    options.assignmentId,
  );
  yield* readAssignmentState(assignment, options.now);
  if (assignment.effectiveAt !== null || assignment.endedAt !== null)
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Only an unactivated scheduled assignment can be retired.",
      }),
    );
  yield* tx.update(tables.synza_subscriptions, assignment.id, {
    endedAt: options.now,
  });
  return assignment.id;
});

// @lat: [[subscriptions#External changes]]
// A verified actual termination cuts eligibility without deleting allocations,
// accepted report outcomes, or another assignment's state.
export const terminateAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  options: {
    readonly customerRowId: string;
    readonly assignmentId: string;
    readonly terminatedAt: Date;
    readonly verifiedAt: Date;
    readonly now: Date;
  },
) {
  const { assignment } = yield* requireAssignment(
    tx,
    tables,
    options.customerRowId,
    options.assignmentId,
  );
  if (
    ![options.now, options.terminatedAt, options.verifiedAt].every((date) =>
      Number.isFinite(date.getTime()),
    ) ||
    options.terminatedAt > options.verifiedAt ||
    options.verifiedAt > options.now ||
    assignment.effectiveAt === null ||
    options.terminatedAt < assignment.effectiveAt
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "INVALID_INPUT", message: "Invalid verified termination." }),
    );
  }
  yield* readAssignmentState(assignment, options.now);
  if (assignment.endedAt !== null) {
    // A later provider end cannot extend a locally replaced assignment. An
    // earlier actual termination can shorten its coverage, never its successor's.
    if (assignment.endedAt <= options.terminatedAt) return assignment.id;
  }
  yield* tx.update(tables.synza_subscriptions, assignment.id, {
    endedAt: options.terminatedAt,
  });
  yield* reconcileAssignmentAllowances(tx, tables, {
    assignmentId: assignment.id,
    asOf: options.now,
  });
  return assignment.id;
});
