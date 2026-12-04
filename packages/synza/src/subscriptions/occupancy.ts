import { DateTime, Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { selectReadyVersions } from "#catalog/versions.ts";
import { findCustomer, validateCustomerId, type CustomerRow } from "#customers/profile.ts";
import { SynzaError } from "#errors/synzaError.ts";

import { assignmentStateAt } from "./assignments.ts";
import { sourceBillingFacts } from "./integration.ts";
import type {
  PurchaseAssignmentFacts as PurchaseAssignment,
  PurchaseOperationFacts as PurchaseOperation,
  PurchaseRow,
  PurchaseCoreTables as PurchaseTables,
  PurchaseVersion as Version,
  PurchaseStore,
} from "./integration.ts";
import {
  resolveDestinations,
  PurchaseError,
  selectPaidPurchaseTransition,
  type PurchaseInput,
} from "./selection.ts";

const inputSchema = Schema.Struct({
  customerId: Schema.String,
  planId: Schema.String.check(Schema.isMinLength(1)),
  requestKey: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  successUrl: Schema.String,
  cancelUrl: Schema.String,
});

const conflict = (message: string) => new PurchaseError({ code: "CONFLICT", message });
const invalidEvidence = () =>
  new PurchaseError({ code: "OUTCOME_UNKNOWN", message: "Purchase evidence is incomplete." });
const admissionEvidenceError = (error: unknown) =>
  error instanceof PurchaseError
    ? error
    : error instanceof SynzaError && error.code === "INTERNAL_ERROR"
      ? new PurchaseError({ code: "INTERNAL_ERROR", message: error.message })
      : invalidEvidence();

type OpenOperation = PurchaseRow & {
  readonly hasUnresolvedRequests: boolean;
};

// @lat: [[subscriptions#Purchase occupancy]]
// Scheduling is a retained result. Only a verified retired target releases its
// fence; missing linkage is not proof that future work was cleared.
export function hasLiveScheduledAssignment(
  operation: Pick<
    PurchaseOperation,
    "outcome" | "resultAssignmentId" | "sourceAssignmentId" | "planVersionId"
  >,
  assignments: readonly PurchaseAssignment[],
  now: Date,
) {
  if (operation.outcome !== "scheduled") return false;
  const linked = assignments.filter((assignment) => assignment.id === operation.resultAssignmentId);
  const assignment = linked[0];
  if (
    operation.resultAssignmentId === null ||
    operation.sourceAssignmentId === null ||
    operation.resultAssignmentId === operation.sourceAssignmentId ||
    linked.length !== 1 ||
    !assignment ||
    assignment.planVersionId !== operation.planVersionId ||
    assignment.sourceAssignmentId !== operation.sourceAssignmentId
  )
    throw invalidEvidence();
  // Callers capture lifecycle validation errors with Effect.try.
  return assignmentStateAt(assignment, now) !== "ended";
}

function versionFor(versions: readonly Version[], id: string) {
  const version = versions.find((row) => row.id === id);
  if (!version) throw invalidEvidence();
  return version;
}

export const preparePurchase = Effect.fnUntraced(function* (
  options: {
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins: readonly string[];
  },
  input: PurchaseInput,
) {
  const request = yield* Schema.decodeEffect(inputSchema)(input).pipe(
    Effect.mapError(
      () => new PurchaseError({ code: "INVALID_INPUT", message: "Invalid purchase input." }),
    ),
  );
  yield* Effect.try({
    try: () => validateCustomerId(request.customerId),
    catch: () => new PurchaseError({ code: "INVALID_INPUT", message: "Invalid Customer ID." }),
  });
  // Snapshot policy and configuration once. No host effects run inside automatic retries.
  return {
    request: { ...request, requestKey: request.requestKey ?? crypto.randomUUID() },
    approvedOrigins: [...options.approvedReturnOrigins],
    returnUrlBase: options.returnUrlBase,
  };
});

// Reads only. Both admission and local activation use this decision in their
// own acceptance transaction; neither caller commits an intermediate decision.
export const resolvePurchase = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseTables,
  prepared: Effect.Success<ReturnType<typeof preparePurchase>>,
  integration: PurchaseStore<E>,
) {
  return yield* resolvePurchaseAt(tx, tables, prepared, integration, yield* DateTime.nowAsDate);
});

export const resolvePurchaseAt = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseTables,
  prepared: Effect.Success<ReturnType<typeof preparePurchase>>,
  integration: PurchaseStore<E>,
  now: Date,
) {
  const { request } = prepared;
  const customer = yield* findCustomer(tx, tables.synza_customers, request.customerId);
  if (!customer) {
    return yield* new PurchaseError({ code: "NOT_FOUND", message: "Customer not found." });
  }
  const intent = yield* resolvePurchaseIntent(tx, prepared, integration, customer);
  if (intent.kind === "retained") return { ...intent, customer };
  // @lat: [[storage#Purchase admission]]
  // Capture and all admission predicates share authority acceptance. Expired access
  // does not release an assignment, and uncertain work does not release occupancy.
  if (customer.removalId !== null) {
    return yield* conflict("Customer removal is in progress.");
  }
  return {
    kind: "selection" as const,
    customer,
    requestKey: request.requestKey,
    requestedPlanId: request.planId,
    invocation: intent.invocation,
    ...(yield* resolveSelection(tx, tables, integration, customer, request.planId, now)),
  };
});

// @lat: [[billingApi#Return destinations]]
// Resolve billing identity before navigation. Nonterminal calls authorize their
// invocation destinations before Customer or purchase state can change.
export const resolvePurchaseIntent = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  prepared: Effect.Success<ReturnType<typeof preparePurchase>>,
  integration: PurchaseStore<E>,
  customer: CustomerRow | undefined,
) {
  const { request, approvedOrigins, returnUrlBase } = prepared;
  // @lat: [[purchases#Reentry and replay]]
  // Resolve the key before current Catalog, occupancy, or relative destination capture.
  const bindings = customer ? yield* integration.find(tx, customer.id, request.requestKey) : [];
  if (bindings.length > 1) return yield* invalidEvidence();
  const existing = bindings[0];
  if (existing) {
    if (request.planId !== existing.requestedPlanId) {
      return yield* conflict("Purchase intent differs from the retained request.");
    }
    if (existing.outcome !== "unresolved") {
      return { kind: "retained" as const, operation: existing, invocation: undefined };
    }
  }
  const destinations = yield* Effect.try({
    try: () => resolveDestinations(request, returnUrlBase, approvedOrigins),
    catch: (error) => (error instanceof PurchaseError ? error : invalidEvidence()),
  });
  const invocation = {
    successUrl: destinations.successUrl,
    cancelUrl: destinations.cancelUrl,
    approvedReturnOrigins: approvedOrigins,
  };
  if (existing) return { kind: "retained" as const, operation: existing, invocation };
  return {
    kind: "new" as const,
    invocation,
  };
});

export const resolveCapturedSelection = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseTables,
  customer: CustomerRow,
  operation: PurchaseOperation,
  integration: PurchaseStore<E>,
) {
  return yield* resolveCapturedSelectionAt(
    tx,
    tables,
    customer,
    operation,
    integration,
    yield* DateTime.nowAsDate,
  );
});

export const resolveCapturedSelectionAt = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseTables,
  customer: CustomerRow,
  operation: PurchaseOperation,
  integration: PurchaseStore<E>,
  now: Date,
) {
  const { requestedPlanId } = operation;
  if (requestedPlanId === null) return yield* invalidEvidence();
  if (customer.removalId !== null || operation.customerId !== customer.id) {
    return yield* conflict("Customer lifecycle state changed.");
  }
  return {
    kind: "selection" as const,
    customer,
    requestKey: operation.requestKey,
    requestedPlanId,
    ...(yield* resolveSelection(
      tx,
      tables,
      integration,
      customer,
      requestedPlanId,
      now,
      operation,
    )),
  };
});

const resolveSelection = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseTables,
  integration: PurchaseStore<E>,
  customer: CustomerRow,
  planId: string,
  now: Date,
  captured?: PurchaseOperation,
) {
  const versions = yield* tx.all(tables.synza_products);
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ customerId: customer.id }));
  const operations = yield* integration.list(tx, customer.id, captured?.id);
  const openOperations: OpenOperation[] = [];
  for (const operation of operations) {
    if (operation.id === captured?.id) continue;
    const { hasUnresolvedRequests } = operation;
    if (
      operation.outcome === "unresolved" ||
      hasUnresolvedRequests ||
      (yield* Effect.try({
        try: () => hasLiveScheduledAssignment(operation, assignments, now),
        catch: admissionEvidenceError,
      }))
    ) {
      openOperations.push({ ...operation, hasUnresolvedRequests });
    }
  }
  const selection = yield* Effect.try({
    try: () => selectAdmission(versions, assignments, openOperations, planId, now, captured),
    catch: admissionEvidenceError,
  });
  const { source, target, samePlan, potentiallyConflictingOperations } = selection;
  const sourceFacts = source
    ? sourceBillingFacts(yield* integration.readSource(tx, customer.id, source, captured?.id))
    : undefined;
  const sourceVersion = source ? versionFor(versions, source.planVersionId) : undefined;
  if (sourceVersion && sourceVersion.amountMinor !== null && sourceFacts?.kind !== "bound") {
    return yield* invalidEvidence();
  }
  // @lat: [[subscriptions#Cross-currency replacement]]
  // A verified cancellation or attached schedule is future work even when
  // no separate local scheduled target exists. Captured reentry can continue
  // its own exact cancellation, but never another operation's future work.
  if (
    !samePlan &&
    sourceVersion?.amountMinor != null &&
    target.amountMinor !== null &&
    target.currency !== sourceVersion.currency &&
    source?.endedAt === null &&
    sourceFacts?.kind === "bound" &&
    sourceFacts.future.kind === "present" &&
    (captured === undefined || sourceFacts.future.ownerId !== captured.id)
  ) {
    return yield* conflict("The requested change conflicts with future work.");
  }
  const hasFuture = yield* Effect.try({
    try: () =>
      source !== undefined &&
      (assignments.some(
        (row) => assignmentStateAt(row, now) === "future" && row.sourceAssignmentId === source.id,
      ) ||
        openOperations.some(
          (row) => row.outcome === "scheduled" && row.sourceAssignmentId === source.id,
        )),
    catch: admissionEvidenceError,
  });
  // Unknown paid cancellation state is not proof that selection is a no-op.
  const noOp =
    samePlan &&
    !hasFuture &&
    (sourceVersion?.amountMinor === null ||
      (sourceFacts?.kind === "bound" && sourceFacts.future.kind === "absent"));
  // @lat: [[subscriptions#Same-Plan resume]]
  // A proven no-op leaves an ordinary pending upgrade untouched. It must not
  // clear payment work or bypass the separate cross-currency conflict rule.
  if (
    potentiallyConflictingOperations.some((operation) => {
      if (operation.outcome === "scheduled" && !operation.hasUnresolvedRequests) return false;
      const upgrade = versionFor(versions, operation.planVersionId);
      const preservesUpgrade =
        noOp &&
        source !== undefined &&
        operation.sourceAssignmentId === source.id &&
        operation.outcome === "unresolved" &&
        upgrade.amountMinor !== null &&
        sourceVersion !== undefined &&
        (sourceVersion.amountMinor === null ||
          selectPaidPurchaseTransition(
            sourceVersion,
            upgrade,
            false,
            operation.replacementTiming,
          ) === "upgrade");
      return !preservesUpgrade;
    })
  ) {
    return yield* conflict("Conflicting purchase work is unresolved.");
  }
  return { source, target, samePlan, noOp, sourceVersion };
});

// @lat: [[subscriptions#Purchase occupancy]]
// Resolve logical occupancy against retained versions, including moved Groups.
export function selectAdmission(
  versions: readonly Version[],
  assignments: readonly PurchaseAssignment[],
  operations: readonly OpenOperation[],
  planId: string,
  now: Date,
  captured?: PurchaseOperation,
) {
  const live = assignments.filter((row) => assignmentStateAt(row, now) !== "ended");
  const sameAssignments = live.filter(
    (row) => versionFor(versions, row.planVersionId).planId === planId,
  );
  if (
    sameAssignments.length > 1 ||
    sameAssignments.some((row) => assignmentStateAt(row, now) === "future") ||
    operations.some((row) => versionFor(versions, row.planVersionId).planId === planId)
  ) {
    throw conflict("The Plan is occupied by scheduled or unresolved work.");
  }
  const current = sameAssignments[0];
  if (
    captured &&
    current &&
    (captured.requestedTransition !== "resume" || current.id !== captured.sourceAssignmentId)
  )
    throw conflict("The captured target is already assigned.");
  const target = captured
    ? versionFor(versions, captured.planVersionId)
    : current
      ? versionFor(versions, current.planVersionId)
      : selectReadyVersions(versions).find((row) => row.planId === planId);
  if (!target) throw new PurchaseError({ code: "NOT_FOUND", message: "Plan not found." });
  if (target.planId !== planId) throw invalidEvidence();
  const sources = current
    ? [current]
    : target.groupId === null
      ? []
      : live.filter(
          (row) =>
            assignmentStateAt(row, now) === "current" &&
            versionFor(versions, row.planVersionId).groupId === target.groupId,
        );
  if (sources.length > 1) throw invalidEvidence();
  let source = sources[0];
  // @lat: [[purchases#Reentry and replay]]
  // Only this admitted currency replacement may retain its terminated source.
  // New selection never searches ended history, and no successor is displaced.
  if (!source && captured && captured.sourceAssignmentId !== null) {
    const original = assignments.find((row) => row.id === captured.sourceAssignmentId);
    const originalVersion = original ? versionFor(versions, original.planVersionId) : undefined;
    if (
      captured.outcome === "unresolved" &&
      captured.requestedTransition === "selectPlan" &&
      captured.resultAssignmentId === null &&
      captured.hasBoundSource &&
      original !== undefined &&
      assignmentStateAt(original, now) === "ended" &&
      original.effectiveAt !== null &&
      original.endedAt !== null &&
      original.effectiveAt <= captured.admittedAt &&
      captured.admittedAt < original.endedAt &&
      original.endedAt <= now &&
      originalVersion?.amountMinor != null &&
      target.amountMinor !== null &&
      originalVersion.planId !== target.planId &&
      originalVersion.currency !== null &&
      target.currency !== null &&
      originalVersion.currency !== target.currency &&
      target.groupId !== null &&
      originalVersion.groupId === target.groupId &&
      !assignments.some(
        (row) =>
          row.sourceAssignmentId === original.id &&
          row.effectiveAt !== null &&
          row.endedAt?.getTime() !== row.effectiveAt.getTime(),
      ) &&
      !live.some((row) => versionFor(versions, row.planVersionId).groupId === target.groupId) &&
      !operations.some(
        (row) =>
          row.sourceAssignmentId === original.id ||
          versionFor(versions, row.planVersionId).groupId === target.groupId,
      )
    )
      source = original;
  }
  if (captured && (source?.id ?? null) !== captured.sourceAssignmentId) {
    throw conflict("The captured source is no longer current.");
  }
  const samePlan = current !== undefined;
  const sourceVersion = source ? versionFor(versions, source.planVersionId) : undefined;
  const potentiallyConflictingOperations = operations.filter(
    (row) =>
      (source !== undefined && row.sourceAssignmentId === source.id) ||
      (target.groupId !== null &&
        versionFor(versions, row.planVersionId).groupId === target.groupId),
  );
  const future =
    live.some(
      (row) =>
        assignmentStateAt(row, now) === "future" &&
        ((source !== undefined && row.sourceAssignmentId === source.id) ||
          (target.groupId !== null &&
            versionFor(versions, row.planVersionId).groupId === target.groupId)),
    ) || potentiallyConflictingOperations.length > 0;
  if (future && !samePlan) {
    // @lat: [[subscriptions#Conflicting and future changes]]
    // Only the selected same-currency upgrade or lower-target replacement paths
    // may clear/replace future work. Admission does not perform that cleanup.
    const allowed =
      sourceVersion !== undefined &&
      (target.amountMinor === null || target.currency === sourceVersion.currency);
    if (!allowed) throw conflict("The requested change conflicts with future work.");
  }
  return { source, target, samePlan, potentiallyConflictingOperations };
}
