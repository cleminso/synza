import { Data, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { ensureFreeDefaults } from "#customers/defaults.ts";
import type { CustomerProvider } from "#customers/integration.ts";
import type { CustomerTables } from "#customers/profile.ts";

import {
  acceptAssignmentCoverage,
  stageAssignmentActivation,
  readAssignmentSelection,
  assignmentCoverageChangeAt,
  scheduleAssignment,
  terminateAssignment,
  type VerifiedAssignmentCoverage,
  type VerifiedSourceCancellation,
  type PurchaseVersion,
  type PurchaseAssignmentFacts,
} from "./assignments.ts";
import { resolveCapturedSelectionAt, hasAcceptedFuturePurchase } from "./occupancy.ts";
import type { PurchaseCoreTables, PurchaseRow } from "./purchases.ts";
import { listPurchases, readPurchase, recordPurchaseOutcome } from "./purchases.ts";
import { decodeCapturedPurchaseTransition } from "./selection.ts";
import type { PurchaseIntegration } from "./selection.ts";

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
        readonly retainedScheduleUpdate?: true | undefined;
      }
    | {
        readonly kind: "scheduledService";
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
      prior.resultAssignmentId !== null ||
      prior.scheduledFor === null ||
      prior.outcome !== "scheduled"
    ) {
      return yield* conflict("Confirmed future intent no longer matches retained work.");
    }
    const sources = yield* tx.all(
      tables.synza_subscriptions.where({ id: purchase.sourceAssignmentId }),
    );
    const source = sources[0];
    if (
      sources.length !== 1 ||
      !source ||
      source.customerId !== purchase.customerId ||
      source.effectiveAt === null ||
      source.effectiveAt > now ||
      source.endedAt !== null
    ) {
      return yield* conflict("The captured source cannot clear future intent.");
    }
    if (source.acceptedFuturePurchaseId === prior.id) {
      yield* tx.update(tables.synza_subscriptions, source.id, { acceptedFuturePurchaseId: null });
      changed = true;
    } else if (source.acceptedFuturePurchaseId !== null) {
      return yield* conflict("A different future selection occupies the source.");
    }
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
    readonly providerFacts: Pick<PurchaseIntegration<E>, "readSource" | "hasUnresolvedRequests">;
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
  | Effect.Error<ReturnType<typeof stageAssignmentActivation>>
> {
  const { now, evidence } = options;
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
      retained.resultAssignmentId !== null ||
      retained.sourceAssignmentId === null
    ) {
      return yield* conflict("The verified target is not the retained scheduled selection.");
    }
    const facts = yield* readAssignmentSelection(tx, tables, customer, now);
    const target = facts.versions.find((row) => row.id === retained.planVersionId);
    if (!target || (target.amountMinor === null) !== (evidence.coverage === null)) {
      return yield* evidenceInvalid("Scheduled service does not match the captured terms.");
    }
    const source = facts.assignmentStates.find(
      ({ assignment }) => assignment.id === retained.sourceAssignmentId,
    )?.assignment;
    if (
      !source ||
      source.acceptedFuturePurchaseId !== retained.id ||
      !retained.scheduledFor ||
      !validInstant(retained.scheduledFor)
    ) {
      return yield* conflict("The retained scheduled target is no longer awaiting activation.");
    }
    if (now < retained.scheduledFor) {
      return { outcome: "scheduled" as const, assignmentId: null, changed: false };
    }
    if (evidence.coverage === null) {
      const cancellation = evidence.sourceCancellation;
      if (
        !cancellation ||
        cancellation.assignmentId !== retained.sourceAssignmentId ||
        !verificationIsCurrent(now, cancellation.verifiedAt) ||
        !validInstant(cancellation.endsAt) ||
        retained.scheduledFor.getTime() !== cancellation.endsAt.getTime()
      ) {
        return yield* evidenceInvalid("Free activation requires the original source cutoff.");
      }
    }
    yield* assertNoCompetingPurchases(
      tx,
      tables,
      options.providerFacts,
      retained.customerId,
      retained.id,
      retained.sourceAssignmentId,
      target,
      facts.versions,
      facts.assignmentStates.map(({ assignment }) => assignment),
    );
    // @lat: [[subscriptions#Scheduled activation]]
    // Activation creates the target only at or after the boundary and never backdates access.
    const assignmentId = yield* stageAssignmentActivation(
      tx,
      tables,
      {
        selection: {
          ...facts,
          customer,
          target,
          source,
          sourceVersion: facts.versions.find((row) => row.id === source.planVersionId),
        },
        now,
        verifiedCoverage: evidence.coverage,
        scheduled: {
          scheduledFor: retained.scheduledFor,
          effectiveAt: now,
        },
      },
      undefined,
    );
    yield* tx.update(tables.synza_subscriptions, source.id, { acceptedFuturePurchaseId: null });
    yield* recordPurchaseOutcome(tx, tables, retained.id, {
      outcome: "accepted",
      resultAssignmentId: assignmentId,
    });
    return { outcome: "accepted", assignmentId, changed: true };
  }
  if (evidence.kind === "futureCleared") {
    // Clearance still validates retained intent before changing assignment linkage.
    yield* readPurchase(tx, tables, retained);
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
    retained,
    options.providerFacts,
    now,
  );
  const { operation } = selection;
  if (evidence.kind === "sourceCurrent") {
    if (
      operation.requestedTransition !== "resume" ||
      !selection.samePlan ||
      !selection.source ||
      selection.source.planVersionId !== retained.planVersionId
    ) {
      return yield* conflict("Current-source evidence does not establish the captured resume.");
    }
    const hasFuture = selection.source.acceptedFuturePurchaseId !== null;
    if (hasFuture) return yield* conflict("Local future intent has not been cleared.");
    yield* recordPurchaseOutcome(tx, tables, retained.id, {
      outcome: "accepted",
      resultAssignmentId: selection.source.id,
    });
    return { outcome: "accepted", assignmentId: selection.source.id, changed: true };
  }
  if (selection.samePlan) return yield* conflict("A replacement cannot resume the current Plan.");
  if (evidence.kind === "futureTerms") {
    if (
      evidence.retainedScheduleUpdate &&
      (retained.replacementTiming !== "periodEnd" ||
        selection.target.amountMinor === null ||
        (retained.scheduledFor !== null &&
          retained.scheduledFor.getTime() !== evidence.scheduledFor.getTime()))
    )
      return yield* evidenceInvalid("Retained schedule execution differs from captured intent.");
    yield* scheduleAssignment(tx, tables, {
      selection,
      purchaseId: retained.id,
      scheduledFor: evidence.scheduledFor,
      replacementTiming: retained.replacementTiming,
      retainedScheduleUpdate: evidence.retainedScheduleUpdate,
      now,
    });
    yield* recordPurchaseOutcome(tx, tables, retained.id, {
      outcome: "scheduled",
      resultAssignmentId: null,
    });
    yield* tx.update(tables.synza_purchases, retained.id, { scheduledFor: evidence.scheduledFor });
    return { outcome: "scheduled", assignmentId: null, changed: true };
  }
  if (selection.target.amountMinor === null) {
    return yield* evidenceInvalid("Paid service cannot activate Free terms.");
  }
  let paidReplacement: "upgrade" | "crossCurrency" | undefined;
  if (selection.sourceVersion?.amountMinor != null) {
    const transition = decodeCapturedPurchaseTransition(
      selection.sourceVersion,
      selection.target,
      false,
      operation.replacementTiming,
    );
    if (
      (transition === "upgrade" && !evidence.originalUpgrade) ||
      (transition !== "upgrade" && transition !== "crossCurrency") ||
      (evidence.originalUpgrade && operation.replacementTiming === "periodEnd")
    ) {
      return yield* evidenceInvalid("Settlement does not establish this captured replacement.");
    }
    paidReplacement =
      evidence.originalUpgrade && transition === "crossCurrency" ? undefined : transition;
  } else if (evidence.originalUpgrade || evidence.sourceCancellation) {
    return yield* evidenceInvalid("Initial service does not have a paid source.");
  }
  const assignmentId = yield* stageAssignmentActivation(
    tx,
    tables,
    {
      selection,
      now,
      verifiedCoverage: evidence.coverage,
      verifiedSourceCancellation: evidence.sourceCancellation,
    },
    paidReplacement,
  );
  yield* recordPurchaseOutcome(tx, tables, retained.id, {
    outcome: "accepted",
    resultAssignmentId: assignmentId,
  });
  return { outcome: "accepted", assignmentId, changed: true };
});

const assertNoCompetingPurchases = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  providerFacts: Pick<PurchaseIntegration<E>, "hasUnresolvedRequests">,
  customerRowId: string,
  excludedPurchaseId: string | undefined,
  sourceAssignmentId: string | null,
  target: PurchaseVersion,
  versions: readonly PurchaseVersion[],
  assignments: readonly PurchaseAssignmentFacts[],
) {
  const operations = yield* listPurchases(
    tx,
    tables,
    providerFacts,
    customerRowId,
    excludedPurchaseId,
  );
  for (const operation of operations) {
    const version = versions.find((row) => row.id === operation.planVersionId);
    if (!version) return yield* evidenceInvalid("An occupied version is missing.");
    const live = yield* Effect.try({
      try: () =>
        operation.outcome === "unresolved" ||
        operation.hasUnresolvedRequests ||
        hasAcceptedFuturePurchase(operation, assignments),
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
    readonly providerFacts: Pick<PurchaseIntegration<E>, "readSource" | "hasUnresolvedRequests">;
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
    const coverage = evidence.coverage;
    const decision = yield* Effect.try({
      try: () => assignmentCoverageChangeAt(assignment, coverage, now),
      catch: () => evidenceInvalid("Verified service or retained coverage is invalid."),
    });
    if (evidence.kind === "service" && decision !== "unchanged") {
      yield* acceptAssignmentCoverage(tx, tables, {
        assignment,
        now,
        verifiedCoverage: coverage,
        change: decision,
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
      const hasFuture = assignment.acceptedFuturePurchaseId !== null;
      if (hasFuture) return yield* conflict("Reversal conflicts with a selected future target.");
      yield* assertNoCompetingPurchases(
        tx,
        tables,
        options.providerFacts,
        evidence.customerRowId,
        evidence.purchaseId,
        assignmentId,
        version,
        versions,
        assignments,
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
      if (!evidence.purchaseId)
        return yield* evidenceInvalid("Schedule closure requires purchase identity.");
      const scheduled = yield* readRetainedPurchase(tx, tables, evidence.purchaseId);
      if (
        scheduled.customerId !== assignment.customerId ||
        scheduled.sourceAssignmentId !== assignment.id ||
        scheduled.outcome !== "scheduled" ||
        scheduled.resultAssignmentId !== null
      ) {
        return yield* conflict("Schedule closure does not identify an unactivated selection.");
      }
      if (assignment.acceptedFuturePurchaseId === scheduled.id) {
        yield* tx.update(tables.synza_subscriptions, assignment.id, {
          acceptedFuturePurchaseId: null,
        });
        changed = true;
      } else if (assignment.acceptedFuturePurchaseId !== null) {
        return yield* conflict("Schedule closure cannot clear a later selection.");
      }
      terminated = evidence.sourceTermination;
      if (terminated && assignment.id !== terminated.assignmentId) {
        return yield* conflict("Schedule closure does not identify the captured source.");
      }
    } else {
      terminated = { assignmentId, planVersionId: version.id, terminatedAt: evidence.terminatedAt };
    }
    if (terminated) {
      const sources =
        terminated.assignmentId === assignment.id
          ? [assignment]
          : yield* tx.all(tables.synza_subscriptions.where({ id: terminated.assignmentId }));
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
        assignment: source,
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
