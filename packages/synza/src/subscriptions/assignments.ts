import { Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import { validateActivationCoverage } from "#allowances/accounting.ts";
import { reconcileAcceptedAssignmentAllowances } from "#allowances/evaluate.ts";
import type { Assignment, AssignmentAllowanceTables } from "#allowances/evaluate.ts";
import type { PlanFields } from "#catalog/versions.ts";
import type { CustomerRow, CustomerTables } from "#customers/profile.ts";
import { SynzaError } from "#errors/synzaError.ts";

import { selectPaidPurchaseTransition } from "./selection.ts";

export type PurchaseAssignmentFacts = {
  readonly id: string;
  readonly planVersionId: string;
  readonly sourceAssignmentId: string | null;
  readonly acceptedFuturePurchaseId: string | null;
  readonly effectiveAt: Date | null;
  readonly endedAt: Date | null;
};

export type PurchaseVersion = PlanFields & { id: string };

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
  readonly synza_subscriptions: TableProxy<Assignment, unknown> & {
    where(filter: { id: string } | { customerId: string }): QueryBuilder<Assignment>;
  };
};

export type AssignmentSelection = {
  readonly customer: CustomerRow;
  readonly target: PurchaseVersion;
  readonly source: Assignment | undefined;
  readonly sourceVersion: PurchaseVersion | undefined;
  readonly versions: readonly PurchaseVersion[];
  readonly assignmentStates: readonly {
    readonly assignment: Assignment;
    readonly state: ReturnType<typeof assignmentStateAt>;
  }[];
};

// Checked facts belong to this transaction attempt, after prerequisite writes.
export const readAssignmentSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionTables,
  customer: CustomerRow,
  now: Date,
) {
  const versions = yield* tx.all(tables.synza_products);
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ customerId: customer.id }));
  const assignmentStates = yield* Effect.try({
    try: () =>
      assignments.map((assignment) => ({ assignment, state: assignmentStateAt(assignment, now) })),
    catch: (error) => error as SynzaError,
  });
  return { versions, assignmentStates };
});

const validateAssignmentCoverages = (states: AssignmentSelection["assignmentStates"]) =>
  Effect.try({
    try: () => {
      for (const { assignment } of states) {
        if (assignment.effectiveAt !== null) validateActivationCoverage(assignment);
      }
    },
    catch: (error) =>
      error instanceof SynzaError
        ? error
        : new SynzaError({
            code: "INTERNAL_ERROR",
            message: "Stored assignment lifecycle is invalid.",
          }),
  });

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

// @lat: [[provider#Verification and uncertain outcomes]]
// The integration owns terms/settlement verification. This helper accepts
// finite coverage with assignment writes; it does not store financial evidence.
// @lat: [[subscriptions#Accepted access]]
type ActivationOptions = {
  readonly selection: AssignmentSelection;
  readonly now: Date;
  readonly verifiedCoverage: VerifiedAssignmentCoverage | null;
  readonly scheduled?:
    | {
        readonly effectiveAt: Date;
        readonly scheduledFor: Date;
      }
    | undefined;
  readonly verifiedSourceCancellation?: VerifiedSourceCancellation | undefined;
};

// @lat: [[application#Acceptance composition]]
// Completion validates the captured transition in this transaction. Staging
// retains the final source, successor, occupancy, and coverage guards.
export const stageAssignmentActivation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  options: ActivationOptions,
  paidReplacement: "upgrade" | "crossCurrency" | undefined,
) {
  const { customer, target, source, sourceVersion, versions, assignmentStates } = options.selection;
  const {
    scheduled,
    verifiedCoverage: coverage,
    verifiedSourceCancellation: sourceCancellation,
  } = options;
  const sourceAssignmentId = source?.id ?? null;
  const effectiveAt = scheduled?.effectiveAt ?? options.now;
  if (
    !Number.isFinite(options.now.getTime()) ||
    !Number.isFinite(effectiveAt.getTime()) ||
    effectiveAt.getTime() !== options.now.getTime() ||
    (scheduled !== undefined &&
      (!Number.isFinite(scheduled.scheduledFor.getTime()) || scheduled.scheduledFor > options.now))
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "INVALID_INPUT", message: "Invalid activation instant." }),
    );
  }
  if ((target.amountMinor === null) !== (coverage === null) || target.publishedAt === null) {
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
  yield* validateAssignmentCoverages(assignmentStates);
  // @lat: [[subscriptions#Assignment identity]]
  // An accepted successor keeps its predecessor even after ending. Only a
  // retired target with no eligible interval permits another successor.
  if (
    sourceAssignmentId !== null &&
    assignmentStates.some(
      ({ assignment: row }) =>
        row.sourceAssignmentId === sourceAssignmentId &&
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
    assignmentStates.some(({ assignment: row, state }) => {
      if (state === "ended" || row.id === sourceAssignmentId) return false;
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
  if (source !== undefined) {
    if (
      source.effectiveAt === null ||
      source.effectiveAt > options.now ||
      (scheduled === undefined && source.acceptedFuturePurchaseId !== null) ||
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
      if (
        paidReplacement === "crossCurrency" ? !cancellationValid : paidReplacement !== "upgrade"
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
        acceptedFuturePurchaseId: null,
      });
    }
  }
  const fields = {
    customerId: customer.id,
    planVersionId: target.id,
    sourceAssignmentId,
    effectiveAt,
    coverageEndsAt: coverage?.endsAt ?? null,
  };
  const assignment = yield* tx.insert(tables.synza_subscriptions, fields);
  yield* reconcileAcceptedAssignmentAllowances(tx, tables, assignment, options.now);
  return assignment.id;
});

// @lat: [[subscriptions#Scheduled activation]]
// The integration verifies future intent and its billing boundary before this
// call. Coverage expiry does not release occupancy or prove that boundary.
// Purchase admission and provider-operation correlation share this transaction.
export const scheduleAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionTables,
  options: {
    readonly selection: AssignmentSelection;
    readonly now: Date;
    readonly scheduledFor: Date;
    readonly purchaseId: string;
    readonly replacementTiming?: "immediate" | "periodEnd" | null | undefined;
    readonly retainedScheduleUpdate?: true | undefined;
  },
) {
  const { source, sourceVersion, target, assignmentStates } = options.selection;
  if (
    source === undefined ||
    !Number.isFinite(options.now.getTime()) ||
    !Number.isFinite(options.scheduledFor.getTime()) ||
    (options.scheduledFor <= options.now && !options.retainedScheduleUpdate)
  ) {
    return yield* Effect.fail(
      new SynzaError({ code: "INVALID_INPUT", message: "Invalid scheduled boundary." }),
    );
  }
  const transition = sourceVersion
    ? selectPaidPurchaseTransition(sourceVersion, target, false, options.replacementTiming)
    : undefined;
  if (
    source.effectiveAt === null ||
    source.effectiveAt > options.now ||
    source.endedAt !== null ||
    !sourceVersion ||
    sourceVersion.amountMinor === null ||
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
  yield* validateAssignmentCoverages(assignmentStates);
  if (source.acceptedFuturePurchaseId !== null) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "A replacement is already scheduled." }),
    );
  }
  yield* tx.update(tables.synza_subscriptions, source.id, {
    acceptedFuturePurchaseId: options.purchaseId,
  });
});

// @lat: [[subscriptions#Prospective coverage restoration]]
// The caller verifies scoped current applied terms. Paid service must cover
// acceptance; historical evidence never bridges an uncovered gap.
export const acceptAssignmentCoverage = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  options: {
    readonly assignment: Assignment;
    readonly now: Date;
    readonly verifiedCoverage: VerifiedAssignmentCoverage;
    readonly change: "extend" | "restore";
  },
) {
  const { assignment } = options;
  const proof = options.verifiedCoverage;
  // Completion already classified this row and current proof at the supplied instant.
  yield* Effect.try({
    try: () => validateActivationCoverage(assignment),
    catch: (error) => error as SynzaError,
  });
  const coverageEnd =
    assignment.endedAt !== null && assignment.endedAt < proof.endsAt
      ? assignment.endedAt
      : proof.endsAt;
  // Restoration must settle the old segment before changing its start.
  // Continuous extension preserves eligibility at every accounting instant <= now.
  if (options.change === "restore") {
    yield* reconcileAcceptedAssignmentAllowances(tx, tables, assignment, options.now);
  }
  const fields = {
    ...(options.change === "restore" ? { coverageStartsAt: options.now } : {}),
    coverageEndsAt: coverageEnd,
  };
  yield* tx.update(tables.synza_subscriptions, assignment.id, fields);
  yield* reconcileAcceptedAssignmentAllowances(
    tx,
    tables,
    { ...assignment, ...fields },
    options.now,
  );
  return assignment.id;
});

// @lat: [[subscriptions#External changes]]
// A verified actual termination cuts eligibility without deleting allocations,
// accepted report outcomes, or another assignment's state.
export const terminateAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentTables,
  options: {
    readonly assignment: Assignment;
    readonly terminatedAt: Date;
    readonly verifiedAt: Date;
    readonly now: Date;
  },
) {
  const { assignment } = options;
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
  yield* reconcileAcceptedAssignmentAllowances(
    tx,
    tables,
    { ...assignment, endedAt: options.terminatedAt },
    options.now,
  );
  return assignment.id;
});
