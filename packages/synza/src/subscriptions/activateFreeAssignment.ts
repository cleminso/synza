import { Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";
import { reconcileAssignmentAllowances } from "../allowances/reconcileAssignmentAllowances.ts";
import type { Assignment, AssignmentAllowanceTables } from "../allowances/allowance.storage.ts";
import { parseCoverage } from "../allowances/accounting.ts";
import type { CustomerTables } from "../customers/customer.ts";
import { SynzaError } from "../error/synzaError.ts";
import { nextSequence, nonnegativeCounter } from "../jazz/quantity.ts";
import { assignmentStateAt } from "./assignmentStateAt.ts";

const readAssignmentState = (assignment: Assignment, now: Date) =>
  Effect.try({
    try: () => assignmentStateAt(assignment, now),
    catch: (error) =>
      error instanceof SynzaError
        ? error
        : new SynzaError({
            code: "INTERNAL_ERROR",
            message: "Stored assignment lifecycle is invalid.",
          }),
  });

export type FreeAssignmentTables = AssignmentAllowanceTables &
  Pick<CustomerTables, "synza_products">;

export type SubscriptionTables = Omit<FreeAssignmentTables, "synza_subscriptions"> & {
  readonly synza_subscriptions: TableProxy<
    Assignment & { readonly scheduledFor: Date | null },
    unknown
  > & {
    where(
      filter: { id: string } | { customerId: string },
    ): QueryBuilder<Assignment & { readonly scheduledFor: Date | null }>;
  };
};

type FreeAssignmentInsert = {
  customerId: string;
  planVersionId: string;
  sourceAssignmentId: string | null;
  phase: "assigned";
  effectiveAt: Date;
  activationAcceptedAt: Date;
  activationSequence: bigint;
  acceptedCoverage: readonly { startsAt: string; endsAt: string | null }[];
  recordedAt: Date;
  updatedAt: Date;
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

/** Stage Free activation in the caller's transaction. */
export const activateFreeAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: FreeAssignmentTables,
  options: ActivationInput,
) {
  return yield* activateAssignment(tx, tables, options, null);
});

// @lat: [[provider#Verification and uncertain outcomes]]
// The integration owns terms/settlement verification. This helper accepts
// finite coverage with assignment writes; it does not store financial evidence.
export const activatePaidAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: FreeAssignmentTables,
  options: ActivationInput & {
    readonly verifiedCoverage: VerifiedAssignmentCoverage;
    readonly verifiedSourceCancellation?: VerifiedSourceCancellation | undefined;
  },
) {
  return yield* activateAssignment(
    tx,
    tables,
    options,
    options.verifiedCoverage,
    undefined,
    options.verifiedSourceCancellation,
  );
});

// @lat: [[subscriptions#Accepted access]]
const activateAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: FreeAssignmentTables,
  options: ActivationInput,
  coverage: VerifiedAssignmentCoverage | null,
  scheduled?: {
    readonly assignmentId: string;
    readonly effectiveAt: Date;
    readonly scheduledFor: Date;
  },
  sourceCancellation?: VerifiedSourceCancellation,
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
  const sequence = yield* Effect.try({
    try: () => nextSequence(customer.billingSequence),
    catch: () =>
      new SynzaError({ code: "INTERNAL_ERROR", message: "Customer billing sequence is invalid." }),
  });
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ customerId: customer.id }));
  const states = yield* Effect.forEach(assignments, (row) => readAssignmentState(row, options.now));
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
      source.activationAcceptedAt === null ||
      source.activationAcceptedAt > options.now ||
      source.activationSequence === null ||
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
    const endedSource =
      source.phase === "ended" &&
      source.endedAt !== null &&
      source.endSequence !== null &&
      source.endedAt <= effectiveAt;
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
    if (
      (source.phase !== "assigned" || source.endedAt !== null) &&
      !endedCrossSource &&
      !endedScheduledSource
    ) {
      return yield* Effect.fail(
        new SynzaError({ code: "CONFLICT", message: "The captured source cannot be replaced." }),
      );
    }
    sourceAlreadyEnded = endedCrossSource || endedScheduledSource;
    if (sourceVersion.amountMinor !== null && scheduled === undefined) {
      const crossCurrency = sourceVersion.currency !== target.currency;
      if (
        target.amountMinor === null ||
        (crossCurrency
          ? !cancellationValid
          : sourceVersion.billingInterval !== target.billingInterval ||
            target.amountMinor <= sourceVersion.amountMinor)
      ) {
        return yield* Effect.fail(
          new SynzaError({
            code: "CONFLICT",
            message: "Paid replacement requires verified transition terms.",
          }),
        );
      }
    }
    const sourceSequence = source.activationSequence;
    yield* Effect.try({
      try: () => {
        if (nonnegativeCounter(sourceSequence) >= sequence) throw new Error();
        if (sourceAlreadyEnded) {
          const endSequence = nonnegativeCounter(source.endSequence!);
          if (endSequence <= sourceSequence || endSequence >= sequence) throw new Error();
        }
      },
      catch: () =>
        new SynzaError({
          code: "INTERNAL_ERROR",
          message: "Assignment business order is invalid.",
        }),
    });
    // @lat: [[allowances#Safety requirements]]
    // Preserve verified coverage history. endedAt cuts eligibility, including
    // replacement at the source's activation instant; no empty interval is needed.
    if (!sourceAlreadyEnded) {
      yield* tx.update(tables.synza_subscriptions, source.id, {
        phase: "ended",
        endedAt: effectiveAt,
        endSequence: sequence,
        updatedAt: options.now,
      });
    }
  }
  yield* tx.update(tables.synza_customers, customer.id, {
    billingSequence: sequence,
    updatedAt: options.now,
  });
  const fields = {
    customerId: customer.id,
    planVersionId: target.id,
    sourceAssignmentId: options.sourceAssignmentId,
    phase: "assigned",
    effectiveAt,
    activationAcceptedAt: options.now,
    activationSequence: sequence,
    acceptedCoverage: [
      { startsAt: effectiveAt.toISOString(), endsAt: coverage?.endsAt.toISOString() ?? null },
    ],
    updatedAt: options.now,
  } satisfies Omit<FreeAssignmentInsert, "recordedAt">;
  let assignmentId: string;
  if (scheduled === undefined) {
    assignmentId = (yield* tx.insert(tables.synza_subscriptions, {
      ...fields,
      recordedAt: options.now,
    })).id;
  } else {
    assignmentId = scheduled.assignmentId;
    yield* tx.update(tables.synza_subscriptions, assignmentId, fields);
  }
  // @lat: [[storage#Allowance evaluation]]
  // Finish source earning through its cutoff, including removed Features. The
  // target seam owns Fresh/Continue and any shared-boundary corrections.
  if (options.sourceAssignmentId !== null && !sourceAlreadyEnded) {
    yield* reconcileAssignmentAllowances(tx, tables, {
      assignmentId: options.sourceAssignmentId,
      asOf: options.now,
    });
  }
  yield* reconcileAssignmentAllowances(tx, tables, {
    assignmentId,
    asOf: options.now,
  });
  return assignmentId;
});

const requireAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: FreeAssignmentTables,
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
  options: ActivationInput & { readonly scheduledFor: Date },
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
  if (
    source.phase !== "assigned" ||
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
    (target.amountMinor !== null && target.currency !== sourceVersion.currency) ||
    (target.amountMinor !== null &&
      target.billingInterval === sourceVersion.billingInterval &&
      target.amountMinor > sourceVersion.amountMinor)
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
    phase: "scheduled",
    scheduledFor: options.scheduledFor,
    recordedAt: options.now,
    updatedAt: options.now,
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
  if (assignment.activationAcceptedAt !== null || assignment.phase === "ended")
    return assignment.id;
  const rows = yield* tx.all(tables.synza_subscriptions.where({ id: assignment.id }));
  const scheduled = rows[0];
  if (
    assignment.phase !== "scheduled" ||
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

// @lat: [[subscriptions#Late confirmation of existing coverage]]
// This fact attests exact uninterrupted coverage under the captured terms, not
// payment alone. Merge only with accepted coverage; never infer a covered gap.
export const extendAssignmentCoverage = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: FreeAssignmentTables,
  options: {
    readonly customerRowId: string;
    readonly assignmentId: string;
    readonly now: Date;
    readonly verifiedCoverage: VerifiedAssignmentCoverage;
  },
) {
  const { customer, assignment } = yield* requireAssignment(
    tx,
    tables,
    options.customerRowId,
    options.assignmentId,
  );
  const proof = options.verifiedCoverage;
  const state = yield* readAssignmentState(assignment, options.now);
  const intervals = yield* Effect.try({
    try: () => parseCoverage(assignment.acceptedCoverage),
    catch: () => new SynzaError({ code: "INTERNAL_ERROR", message: "Invalid accepted coverage." }),
  });
  const last = intervals.at(-1);
  if (
    state !== "current" ||
    !last ||
    last.endsAt === null ||
    ![proof.startsAt, proof.endsAt, proof.verifiedAt].every((date) =>
      Number.isFinite(date.getTime()),
    ) ||
    proof.verifiedAt > options.now ||
    proof.startsAt >= proof.endsAt ||
    proof.startsAt > last.endsAt
  ) {
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Coverage does not extend the current assignment.",
      }),
    );
  }
  const coverageEnd =
    assignment.endedAt !== null && assignment.endedAt < proof.endsAt
      ? assignment.endedAt
      : proof.endsAt;
  if (coverageEnd <= last.endsAt) return assignment.id;
  const sequence = yield* Effect.try({
    try: () => nextSequence(customer.billingSequence),
    catch: () => new SynzaError({ code: "INTERNAL_ERROR", message: "Invalid billing sequence." }),
  });
  yield* tx.update(tables.synza_customers, customer.id, {
    billingSequence: sequence,
    updatedAt: options.now,
  });
  yield* tx.update(tables.synza_subscriptions, assignment.id, {
    acceptedCoverage: intervals.map((interval, index) => ({
      startsAt: interval.startsAt.toISOString(),
      endsAt:
        (index === intervals.length - 1 ? coverageEnd : interval.endsAt)?.toISOString() ?? null,
    })),
    updatedAt: options.now,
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
    source.activationAcceptedAt === null ||
    source.activationAcceptedAt > options.now ||
    source.activationSequence === null ||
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
    target.phase === "ended" &&
    (target.effectiveAt === null ||
      target.endedAt?.getTime() === target.effectiveAt.getTime());
  if (
    retired &&
    source.phase === "assigned" &&
    source.endedAt === null
  ) {
    return source.id;
  }
  const unactivated = target.phase === "scheduled";
  const acceptedFuture =
    target.phase === "assigned" &&
    target.activationAcceptedAt !== null &&
    target.activationAcceptedAt <= options.now &&
    target.endedAt === null;
  if (
    targetState !== "future" ||
    (!unactivated && !acceptedFuture) ||
    (unactivated
      ? target.scheduledFor === null ||
        !Number.isFinite(target.scheduledFor.getTime()) ||
        target.scheduledFor <= source.effectiveAt ||
        source.phase !== "assigned" ||
        source.endedAt !== null
      : source.phase !== "ended" ||
        source.endedAt?.getTime() !== target.effectiveAt?.getTime() ||
        source.endSequence !== target.activationSequence)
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
        row.id !== target.id && row.sourceAssignmentId === source.id && states[index] === "future",
    )
  ) {
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Another future assignment occupies this source.",
      }),
    );
  }
  const sequence = yield* Effect.try({
    try: () => {
      const next = nextSequence(customer.billingSequence);
      if (
        nonnegativeCounter(source.activationSequence!) >= next ||
        (target.activationSequence !== null &&
          nonnegativeCounter(target.activationSequence) >= next)
      ) {
        throw new Error();
      }
      return next;
    },
    catch: () =>
      new SynzaError({ code: "INTERNAL_ERROR", message: "Invalid assignment business order." }),
  });
  yield* tx.update(tables.synza_customers, customer.id, {
    billingSequence: sequence,
    updatedAt: options.now,
  });
  if (acceptedFuture) {
    yield* tx.update(tables.synza_subscriptions, source.id, {
      phase: "assigned",
      endedAt: null,
      endSequence: null,
      updatedAt: options.now,
    });
  }
  yield* tx.update(tables.synza_subscriptions, target.id, {
    phase: "ended",
    endedAt: target.effectiveAt ?? options.now,
    endSequence: sequence,
    updatedAt: options.now,
  });
  return source.id;
});

// @lat: [[subscriptions#External schedule closure]]
// The caller verifies closure. Retirement must not restore or otherwise change
// the source, which may already have terminated.
export const retireScheduledAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: FreeAssignmentTables,
  options: {
    readonly customerRowId: string;
    readonly assignmentId: string;
    readonly now: Date;
  },
) {
  const { customer, assignment } = yield* requireAssignment(
    tx, tables, options.customerRowId, options.assignmentId,
  );
  yield* readAssignmentState(assignment, options.now);
  if (assignment.phase !== "scheduled") return yield* Effect.fail(new SynzaError({
    code: "CONFLICT", message: "Only an unactivated scheduled assignment can be retired.",
  }));
  const sequence = yield* Effect.try({
    try: () => nextSequence(customer.billingSequence),
    catch: () => new SynzaError({ code: "INTERNAL_ERROR", message: "Invalid assignment business order." }),
  });
  yield* tx.update(tables.synza_customers, customer.id, {
    billingSequence: sequence, updatedAt: options.now,
  });
  yield* tx.update(tables.synza_subscriptions, assignment.id, {
    phase: "ended", endedAt: options.now, endSequence: sequence, updatedAt: options.now,
  });
  return assignment.id;
});

// @lat: [[subscriptions#External changes]]
// A verified actual termination cuts eligibility without deleting allocations,
// deductions, or another assignment's history.
export const terminateAssignment = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: FreeAssignmentTables,
  options: {
    readonly customerRowId: string;
    readonly assignmentId: string;
    readonly terminatedAt: Date;
    readonly verifiedAt: Date;
    readonly now: Date;
  },
) {
  const { customer, assignment } = yield* requireAssignment(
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
  if (assignment.phase === "ended") {
    if (assignment.endedAt === null) {
      return yield* Effect.fail(
        new SynzaError({ code: "INTERNAL_ERROR", message: "Assignment end is missing." }),
      );
    }
    // A later provider end cannot extend a locally replaced assignment. An
    // earlier actual termination can shorten its coverage, never its successor's.
    if (assignment.endedAt <= options.terminatedAt) return assignment.id;
  }
  if (assignment.phase === "scheduled" || assignment.activationSequence === null) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Assignment is not active." }),
    );
  }
  const sequence = yield* Effect.try({
    try: () => nextSequence(customer.billingSequence),
    catch: () => new SynzaError({ code: "INTERNAL_ERROR", message: "Invalid billing sequence." }),
  });
  yield* tx.update(tables.synza_customers, customer.id, {
    billingSequence: sequence,
    updatedAt: options.now,
  });
  yield* tx.update(tables.synza_subscriptions, assignment.id, {
    phase: "ended",
    endedAt: options.terminatedAt,
    endSequence: sequence,
    updatedAt: options.now,
  });
  yield* reconcileAssignmentAllowances(tx, tables, {
    assignmentId: assignment.id,
    asOf: options.now,
  });
  return assignment.id;
});
