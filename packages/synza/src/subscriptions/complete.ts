import { Data, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { ensureFreeDefaults } from "#customers/defaults.ts";
import type { CustomerProvider } from "#customers/integration.ts";
import type { CustomerTables } from "#customers/profile.ts";

import {
  acceptAssignmentCoverage,
  activatePaidAssignment,
  activateScheduledAssignment,
  assignmentStateAt,
  assignmentCoverageChangeAt,
  clearFutureAssignment,
  retireScheduledAssignment,
  scheduleAssignment,
  terminateAssignment,
  type VerifiedAssignmentCoverage,
  type VerifiedSourceCancellation,
} from "./assignments.ts";
import type { PurchaseCoreTables, PurchaseRow, PurchaseStore } from "./integration.ts";
import { resolveCapturedSelectionAt, hasLiveScheduledAssignment } from "./occupancy.ts";
import { readPurchase, recordPurchaseOutcome } from "./purchases.ts";
import { selectPaidPurchaseTransition } from "./selection.ts";

export class CompletionEvidenceInvalid extends Data.TaggedError("CompletionEvidenceInvalid")<{
  readonly reason: string;
}> {}

export class CompletionConflict extends Data.TaggedError("CompletionConflict")<{
  readonly reason: string;
}> {}

type PurchaseClaim = {
  readonly customerRowId: string;
  readonly planVersionId: string;
  readonly sourceAssignmentId: string | null;
  readonly verifiedAt: Date;
};

export type ClearedPurchase = {
  readonly purchaseId: string;
  readonly assignmentId: string;
};

// @lat: [[application#Provider interfaces]]
// These claims refer to retained billing identity. Provider resources and sender
// fences stay with the verifier; core chooses the resulting billing change.
export type PurchaseCompletionEvidence = PurchaseClaim &
  (
    | {
        readonly kind: "paidService";
        readonly coverage: VerifiedAssignmentCoverage;
        readonly originalUpgrade?: true | undefined;
        readonly sourceCancellation?: VerifiedSourceCancellation | undefined;
      }
    | {
        readonly kind: "futureTerms";
        readonly scheduledFor: Date;
        readonly replacedPurchases: readonly ClearedPurchase[];
      }
    | {
        readonly kind: "scheduledService";
        readonly assignmentId: string;
        readonly coverage: VerifiedAssignmentCoverage | null;
        readonly sourceCancellation?: VerifiedSourceCancellation | undefined;
      }
    | {
        readonly kind: "futureCleared";
        readonly clearedPurchases: readonly ClearedPurchase[];
      }
    | { readonly kind: "sourceCurrent" }
    | { readonly kind: "closed"; readonly reason: string }
  );

export type StagedPurchaseCompletion = {
  readonly outcome: PurchaseRow["outcome"];
  readonly assignmentId: string | null;
  readonly changed: boolean;
};

const evidenceInvalid = (reason: string) => new CompletionEvidenceInvalid({ reason });
const conflict = (reason: string) => new CompletionConflict({ reason });
const validInstant = (instant: Date) =>
  instant instanceof Date && Number.isFinite(instant.getTime());

function verificationIsCurrent(now: Date, verifiedAt: Date) {
  return validInstant(now) && validInstant(verifiedAt) && verifiedAt <= now;
}

const readRetainedPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  purchaseId: string,
) {
  const rows = yield* tx.all(tables.synza_purchases.where({ id: purchaseId }));
  if (rows.length !== 1 || !rows[0]) {
    return yield* evidenceInvalid("The original purchase is missing or ambiguous.");
  }
  return rows[0];
});

const readCompletionCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  customerRowId: string,
) {
  const rows = yield* tx.all(tables.synza_customers.where({ id: customerRowId }));
  if (rows.length !== 1 || !rows[0] || rows[0].removalId !== null) {
    return yield* conflict("Customer lifecycle state changed.");
  }
  return rows[0];
});

const clearConfirmedFuture = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  purchase: PurchaseRow,
  cleared: readonly ClearedPurchase[],
  now: Date,
) {
  if (
    purchase.sourceAssignmentId === null ||
    new Set(cleared.map((row) => row.purchaseId)).size !== cleared.length
  ) {
    return yield* evidenceInvalid("Future clearance does not identify one captured source.");
  }
  let changed = false;
  for (const expected of cleared) {
    const prior = yield* readRetainedPurchase(tx, tables, expected.purchaseId);
    if (
      prior.id === purchase.id ||
      prior.customerId !== purchase.customerId ||
      prior.sourceAssignmentId !== purchase.sourceAssignmentId ||
      prior.resultAssignmentId !== expected.assignmentId ||
      (prior.outcome !== "accepted" && prior.outcome !== "scheduled")
    ) {
      return yield* conflict("Confirmed future intent no longer matches retained work.");
    }
    const [target] = yield* tx.all(tables.synza_subscriptions.where({ id: expected.assignmentId }));
    const [source] = yield* tx.all(
      tables.synza_subscriptions.where({ id: purchase.sourceAssignmentId }),
    );
    yield* clearFutureAssignment(tx, tables, {
      customerRowId: purchase.customerId,
      sourceAssignmentId: purchase.sourceAssignmentId,
      futureAssignmentId: expected.assignmentId,
      now,
    });
    changed ||= target?.endedAt === null || source?.endedAt !== null;
  }
  return changed;
});

// @lat: [[application#Acceptance composition]]
// The adapter composes provider facts and receipt completion around this whole
// core write group. A returned result is staged, not authority-confirmed.
export const completePurchase = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  purchaseId: string,
  options: {
    readonly now: Date;
    readonly occupancy: PurchaseStore<E>;
    readonly evidence: PurchaseCompletionEvidence;
  },
): Effect.fn.Return<
  StagedPurchaseCompletion,
  | E
  | CompletionEvidenceInvalid
  | CompletionConflict
  | Effect.Error<ReturnType<typeof readRetainedPurchase>>
  | Effect.Error<ReturnType<typeof readPurchase>>
  | Effect.Error<ReturnType<typeof resolveCapturedSelectionAt<E>>>
  | Effect.Error<ReturnType<typeof activatePaidAssignment>>
> {
  const { now, evidence, occupancy } = options;
  if (!verificationIsCurrent(now, evidence.verifiedAt)) {
    return yield* evidenceInvalid("Verification does not precede this acceptance attempt.");
  }
  const retained = yield* readRetainedPurchase(tx, tables, purchaseId);
  if (
    retained.customerId !== evidence.customerRowId ||
    retained.planVersionId !== evidence.planVersionId ||
    retained.sourceAssignmentId !== evidence.sourceAssignmentId
  ) {
    return yield* conflict("Verified facts do not match the captured purchase.");
  }
  // @lat: [[purchases#Reentry and replay]]
  // Terminal replay needs retained identity, not a still-current historical source.
  if (
    retained.outcome === "accepted" ||
    retained.outcome === "closedWithoutActivation" ||
    (retained.outcome === "scheduled" && evidence.kind !== "scheduledService")
  ) {
    return {
      outcome: retained.outcome,
      assignmentId: retained.resultAssignmentId,
      changed: false,
    };
  }
  const customer = yield* readCompletionCustomer(tx, tables, retained.customerId);
  if (evidence.kind === "closed") {
    if (retained.outcome !== "unresolved" || evidence.reason.length === 0) {
      return yield* conflict("Only unresolved work can close without activation.");
    }
    yield* recordPurchaseOutcome(tx, tables, retained.id, {
      outcome: "closedWithoutActivation",
      resultAssignmentId: retained.resultAssignmentId,
      terminalReason: evidence.reason,
    });
    return {
      outcome: "closedWithoutActivation",
      assignmentId: retained.resultAssignmentId,
      changed: false,
    };
  }
  if (evidence.kind === "scheduledService") {
    if (
      retained.outcome !== "scheduled" ||
      retained.resultAssignmentId !== evidence.assignmentId ||
      retained.sourceAssignmentId === null
    ) {
      return yield* conflict("The verified target is not the retained scheduled assignment.");
    }
    const [target] = yield* tx.all(tables.synza_products.where({ id: retained.planVersionId }));
    if (!target || (target.amountMinor === null) !== (evidence.coverage === null)) {
      return yield* evidenceInvalid("Scheduled service does not match the captured terms.");
    }
    const scheduledRows = yield* tx.all(
      tables.synza_subscriptions.where({ id: evidence.assignmentId }),
    );
    const scheduled = scheduledRows[0];
    if (
      scheduledRows.length !== 1 ||
      !scheduled ||
      scheduled.customerId !== retained.customerId ||
      scheduled.planVersionId !== retained.planVersionId ||
      scheduled.sourceAssignmentId !== retained.sourceAssignmentId ||
      scheduled.effectiveAt !== null ||
      scheduled.endedAt !== null ||
      !scheduled.scheduledFor ||
      !validInstant(scheduled.scheduledFor)
    ) {
      return yield* conflict("The retained scheduled target is no longer awaiting activation.");
    }
    if (evidence.coverage === null) {
      const cancellation = evidence.sourceCancellation;
      if (
        !cancellation ||
        cancellation.assignmentId !== retained.sourceAssignmentId ||
        !verificationIsCurrent(now, cancellation.verifiedAt) ||
        !validInstant(cancellation.endsAt) ||
        scheduled.scheduledFor.getTime() !== cancellation.endsAt.getTime()
      ) {
        return yield* evidenceInvalid("Free activation requires the original source cutoff.");
      }
    }
    yield* assertNoCompetingPurchases(
      tx,
      tables,
      occupancy,
      retained.customerId,
      retained.id,
      retained.sourceAssignmentId,
      retained.planVersionId,
      now,
    );
    const assignmentId = yield* activateScheduledAssignment(tx, tables, {
      customerRowId: customer.id,
      assignmentId: evidence.assignmentId,
      now,
      verifiedCoverage: evidence.coverage,
    });
    yield* recordPurchaseOutcome(tx, tables, retained.id, {
      outcome: "accepted",
      resultAssignmentId: assignmentId,
    });
    return { outcome: "accepted", assignmentId, changed: true };
  }
  const operation = yield* readPurchase(tx, tables, retained);
  if (evidence.kind === "futureCleared") {
    const changed = yield* clearConfirmedFuture(
      tx,
      tables,
      retained,
      evidence.clearedPurchases,
      now,
    );
    return {
      outcome: retained.outcome,
      assignmentId: retained.resultAssignmentId,
      changed,
    };
  }
  if (evidence.kind === "futureTerms") {
    yield* clearConfirmedFuture(tx, tables, retained, evidence.replacedPurchases, now);
  }
  const selection = yield* resolveCapturedSelectionAt(
    tx,
    tables,
    customer,
    operation,
    occupancy,
    now,
  );
  if (evidence.kind === "sourceCurrent") {
    if (
      operation.requestedTransition !== "resume" ||
      !selection.samePlan ||
      !selection.source ||
      selection.source.planVersionId !== retained.planVersionId
    ) {
      return yield* conflict("Current-source evidence does not establish the captured resume.");
    }
    const assignments = yield* tx.all(
      tables.synza_subscriptions.where({ customerId: customer.id }),
    );
    const hasFuture = yield* Effect.try({
      try: () =>
        assignments.some(
          (row) =>
            row.sourceAssignmentId === selection.source!.id &&
            assignmentStateAt(row, now) === "future",
        ),
      catch: () => evidenceInvalid("Stored future assignment evidence is invalid."),
    });
    if (hasFuture) return yield* conflict("Local future intent has not been cleared.");
    yield* recordPurchaseOutcome(tx, tables, retained.id, {
      outcome: "accepted",
      resultAssignmentId: selection.source.id,
    });
    return { outcome: "accepted", assignmentId: selection.source.id, changed: true };
  }
  if (selection.samePlan) return yield* conflict("A replacement cannot resume the current Plan.");
  if (evidence.kind === "futureTerms") {
    const assignmentId = yield* scheduleAssignment(tx, tables, {
      customerRowId: customer.id,
      planVersionId: retained.planVersionId,
      sourceAssignmentId: retained.sourceAssignmentId,
      scheduledFor: evidence.scheduledFor,
      replacementTiming: retained.replacementTiming,
      now,
    });
    yield* recordPurchaseOutcome(tx, tables, retained.id, {
      outcome: "scheduled",
      resultAssignmentId: assignmentId,
    });
    return { outcome: "scheduled", assignmentId, changed: true };
  }
  if (selection.target.amountMinor === null) {
    return yield* evidenceInvalid("Paid service cannot activate Free terms.");
  }
  if (selection.sourceVersion?.amountMinor != null) {
    const transition = selectPaidPurchaseTransition(
      selection.sourceVersion,
      selection.target,
      false,
      evidence.originalUpgrade ? undefined : operation.replacementTiming,
    );
    if (
      (transition === "upgrade" && !evidence.originalUpgrade) ||
      (transition !== "upgrade" && transition !== "crossCurrency") ||
      (evidence.originalUpgrade && operation.replacementTiming === "periodEnd")
    ) {
      return yield* evidenceInvalid("Settlement does not establish this captured replacement.");
    }
  } else if (evidence.originalUpgrade || evidence.sourceCancellation) {
    return yield* evidenceInvalid("Initial service does not have a paid source.");
  }
  const assignmentId = yield* activatePaidAssignment(tx, tables, {
    customerRowId: customer.id,
    planVersionId: retained.planVersionId,
    sourceAssignmentId: retained.sourceAssignmentId,
    now,
    verifiedCoverage: evidence.coverage,
    verifiedSourceCancellation: evidence.sourceCancellation,
    replacementTiming: evidence.originalUpgrade ? "immediate" : retained.replacementTiming,
  });
  yield* recordPurchaseOutcome(tx, tables, retained.id, {
    outcome: "accepted",
    resultAssignmentId: assignmentId,
  });
  return { outcome: "accepted", assignmentId, changed: true };
});

const assertNoCompetingPurchases = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  occupancy: PurchaseStore<E>,
  customerRowId: string,
  excludedPurchaseId: string | undefined,
  sourceAssignmentId: string | null,
  planVersionId: string,
  now: Date,
) {
  const operations = yield* occupancy.list(tx, customerRowId, excludedPurchaseId);
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: customerRowId }),
  );
  const versions = yield* tx.all(tables.synza_products);
  const target = versions.find((row) => row.id === planVersionId);
  if (!target) return yield* evidenceInvalid("The captured version is missing.");
  for (const operation of operations) {
    const version = versions.find((row) => row.id === operation.planVersionId);
    if (!version) return yield* evidenceInvalid("An occupied version is missing.");
    const live = yield* Effect.try({
      try: () =>
        operation.outcome === "unresolved" ||
        operation.hasUnresolvedRequests ||
        hasLiveScheduledAssignment(operation, assignments, now),
      catch: () => evidenceInvalid("Purchase occupancy evidence is invalid."),
    });
    if (
      live &&
      (operation.sourceAssignmentId === sourceAssignmentId ||
        version.planId === target.planId ||
        (target.groupId !== null && version.groupId === target.groupId))
    )
      return yield* conflict("Conflicting purchase work is unresolved.");
  }
});

type AssignmentClaim = {
  readonly customerRowId: string;
  readonly planVersionId: string;
  readonly verifiedAt: Date;
  readonly purchaseId?: string | undefined;
};

export type AssignmentLifecycleEvidence = AssignmentClaim &
  (
    | { readonly kind: "service"; readonly coverage: VerifiedAssignmentCoverage }
    | { readonly kind: "settlement"; readonly coverage: VerifiedAssignmentCoverage }
    | { readonly kind: "cutoff"; readonly endsAt: Date | null }
    | { readonly kind: "terminated"; readonly terminatedAt: Date }
    | {
        readonly kind: "scheduleClosed";
        readonly sourceTermination?:
          | {
              readonly assignmentId: string;
              readonly planVersionId: string;
              readonly terminatedAt: Date;
            }
          | undefined;
      }
  );

// @lat: [[application#Operation cases#Subscription acceptance]]
// Current service and terminal lifecycle evidence do not create a new purchase.
// Defaults follow verified termination, never coverage expiry or schedule status.
export const completeAssignmentLifecycle = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseCoreTables & CustomerTables,
  assignmentId: string,
  options: {
    readonly now: Date;
    readonly occupancy: PurchaseStore<E>;
    readonly occupiedPlanVersions?: CustomerProvider["occupiedPlanVersions"] | undefined;
    readonly evidence: AssignmentLifecycleEvidence;
  },
) {
  const { now, evidence } = options;
  if (!verificationIsCurrent(now, evidence.verifiedAt)) {
    return yield* evidenceInvalid("Verification does not precede this acceptance attempt.");
  }
  yield* readCompletionCustomer(tx, tables, evidence.customerRowId);
  const rows = yield* tx.all(tables.synza_subscriptions.where({ id: assignmentId }));
  const assignment = rows[0];
  if (
    rows.length !== 1 ||
    !assignment ||
    assignment.customerId !== evidence.customerRowId ||
    assignment.planVersionId !== evidence.planVersionId
  )
    return yield* conflict("Verified lifecycle identity changed.");
  const versions = yield* tx.all(tables.synza_products);
  const version = versions.find((row) => row.id === assignment.planVersionId);
  if (!version) return yield* evidenceInvalid("The assignment's exact version is missing.");
  const defaultAssignments: { readonly id: string; readonly planVersionId: string }[] = [];
  let changed = false;
  if (evidence.kind === "service" || evidence.kind === "settlement") {
    if (version.amountMinor === null) {
      return yield* evidenceInvalid("Paid service does not apply to a Free assignment.");
    }
    const decision = yield* Effect.try({
      try: () => assignmentCoverageChangeAt(assignment, evidence.coverage, now),
      catch: () => evidenceInvalid("Verified service or retained coverage is invalid."),
    });
    if (evidence.kind === "service" && decision !== "unchanged") {
      yield* acceptAssignmentCoverage(tx, tables, {
        customerRowId: evidence.customerRowId,
        assignmentId,
        now,
        verifiedCoverage: evidence.coverage,
      });
      changed = true;
    }
  } else if (evidence.kind === "cutoff") {
    if (evidence.endsAt !== null) {
      // Preserve the supported cancellation subset: finite accepted coverage
      // already ends by this cutoff. No new persisted cutoff model is invented.
      if (
        !validInstant(evidence.endsAt) ||
        !assignment.effectiveAt ||
        !assignment.coverageEndsAt ||
        assignment.coverageEndsAt <= assignment.effectiveAt ||
        assignment.coverageEndsAt > evidence.endsAt
      )
        return yield* evidenceInvalid("The future cutoff exceeds verified local coverage.");
    } else {
      const assignments = yield* tx.all(
        tables.synza_subscriptions.where({ customerId: evidence.customerRowId }),
      );
      const hasFuture = yield* Effect.try({
        try: () =>
          assignments.some(
            (row) =>
              row.sourceAssignmentId === assignmentId && assignmentStateAt(row, now) === "future",
          ),
        catch: () => evidenceInvalid("Stored future assignment evidence is invalid."),
      });
      if (hasFuture) return yield* conflict("Reversal conflicts with a selected future target.");
      yield* assertNoCompetingPurchases(
        tx,
        tables,
        options.occupancy,
        evidence.customerRowId,
        evidence.purchaseId,
        assignmentId,
        version.id,
        now,
      );
    }
  } else {
    let terminated:
      | {
          readonly assignmentId: string;
          readonly planVersionId: string;
          readonly terminatedAt: Date;
        }
      | undefined;
    if (evidence.kind === "scheduleClosed") {
      if (assignment.effectiveAt !== null) {
        return yield* conflict(
          "An activated assignment cannot be retired as an unactivated target.",
        );
      }
      if (assignment.endedAt === null) {
        yield* retireScheduledAssignment(tx, tables, {
          customerRowId: evidence.customerRowId,
          assignmentId,
          now,
        });
        changed = true;
      }
      terminated = evidence.sourceTermination;
      if (terminated && assignment.sourceAssignmentId !== terminated.assignmentId) {
        return yield* conflict("Schedule closure does not identify the captured source.");
      }
    } else {
      terminated = { assignmentId, planVersionId: version.id, terminatedAt: evidence.terminatedAt };
    }
    if (terminated) {
      const sources = yield* tx.all(
        tables.synza_subscriptions.where({ id: terminated.assignmentId }),
      );
      const source = sources[0];
      const sourceVersion = versions.find((row) => row.id === terminated.planVersionId);
      if (
        sources.length !== 1 ||
        !source ||
        !sourceVersion ||
        source.customerId !== evidence.customerRowId ||
        source.planVersionId !== terminated.planVersionId
      )
        return yield* conflict("Verified termination identity changed.");
      yield* terminateAssignment(tx, tables, {
        customerRowId: evidence.customerRowId,
        assignmentId: source.id,
        terminatedAt: terminated.terminatedAt,
        verifiedAt: evidence.verifiedAt,
        now,
      });
      changed ||= source.endedAt === null || source.endedAt > terminated.terminatedAt;
      if (sourceVersion.groupId !== null) {
        if (!options.occupiedPlanVersions) {
          return yield* evidenceInvalid(
            "Termination requires transaction-local external occupancy.",
          );
        }
        defaultAssignments.push(
          ...(yield* ensureFreeDefaults(tx, tables, {
            customerRowId: evidence.customerRowId,
            now,
            groupId: sourceVersion.groupId,
            occupiedPlanVersions: options.occupiedPlanVersions,
          })),
        );
        changed ||= defaultAssignments.length > 0;
      }
    }
  }
  return { assignmentId, changed, defaultAssignments };
});
