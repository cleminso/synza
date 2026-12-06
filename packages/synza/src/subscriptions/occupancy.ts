import { DateTime, Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { selectReadyVersions } from "#catalog/versions.ts";
import { findCustomer, validateCustomerId, type CustomerRow } from "#customers/profile.ts";
import { SynzaError } from "#errors/synzaError.ts";

import {
  assignmentStateAt,
  readAssignmentSelection,
  type PurchaseAssignmentFacts as PurchaseAssignment,
  type PurchaseVersion as Version,
} from "./assignments.ts";
import type {
  PurchaseOperationFacts as PurchaseOperation,
  PurchaseRow,
  PurchaseCoreTables as PurchaseTables,
} from "./purchases.ts";
import { derivePurchase, findPurchases, listPurchases, readPurchase } from "./purchases.ts";
import {
  resolveDestinations,
  PurchaseError,
  type PurchaseInput,
  type PurchaseIntegration,
} from "./selection.ts";

const inputSchema = Schema.Struct({
  customerId: Schema.String,
  planId: Schema.String.check(Schema.isMinLength(1)),
  requestKey: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  successUrl: Schema.optional(Schema.String),
  cancelUrl: Schema.optional(Schema.String),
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
// Scheduled outcomes remain replayable. Only the source pointer occupies future selection.
export function hasAcceptedFuturePurchase(
  operation: Pick<
    PurchaseOperation,
    "id" | "outcome" | "resultAssignmentId" | "sourceAssignmentId" | "planVersionId"
  >,
  assignments: readonly PurchaseAssignment[],
) {
  if (operation.outcome !== "scheduled") return false;
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  if (!source || operation.resultAssignmentId !== null) throw invalidEvidence();
  return source.acceptedFuturePurchaseId === operation.id;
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

export const resolvePurchaseAt = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseTables,
  prepared: Effect.Success<ReturnType<typeof preparePurchase>>,
  integration: Pick<PurchaseIntegration<E>, "readSource" | "hasUnresolvedRequests">,
  now: Date,
  loadedCustomer?: CustomerRow,
) {
  const { request } = prepared;
  const customer =
    loadedCustomer ?? (yield* findCustomer(tx, tables.synza_customers, request.customerId));
  if (!customer) {
    return yield* new PurchaseError({ code: "NOT_FOUND", message: "Customer not found." });
  }
  const intent = yield* resolvePurchaseIntent(tx, prepared, tables, customer);
  if (intent.kind === "retained") return { ...intent, customer };
  // @lat: [[storage#Purchase admission]]
  // Capture and all admission predicates share authority acceptance. Expired access
  // does not release an assignment, and uncertain work does not release occupancy.
  if (customer.removalId !== null) {
    return yield* conflict("Customer removal is in progress.");
  }
  const selection = yield* resolveSelection(
    tx,
    tables,
    integration,
    customer,
    request.planId,
    now,
    yield* readAssignmentSelection(tx, tables, customer, now),
  );
  return {
    kind: "selection" as const,
    customer,
    requestKey: request.requestKey,
    requestedPlanId: request.planId,
    invocation: intent.invocation,
    ...selection,
  };
});

// @lat: [[billingApi#Return destinations]]
// Resolve billing identity before navigation. Nonterminal calls authorize their
// invocation destinations before Customer or purchase state can change.
export const resolvePurchaseIntent = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  prepared: Effect.Success<ReturnType<typeof preparePurchase>>,
  tables: PurchaseTables,
  customer: CustomerRow | undefined,
) {
  const { request, approvedOrigins, returnUrlBase } = prepared;
  // @lat: [[purchases#Reentry and replay]]
  // Resolve the key before current Catalog, occupancy, or relative destination capture.
  const bindings = customer
    ? yield* findPurchases(tx, tables, customer.id, request.requestKey)
    : [];
  if (bindings.length > 1) return yield* invalidEvidence();
  const existing = bindings[0];
  if (existing) {
    if (request.planId !== existing.requestedPlanId) {
      return yield* conflict("Purchase intent differs from the retained request.");
    }
    if (existing.outcome !== "unresolved") {
      return {
        kind: "retained" as const,
        operation: { ...existing, outcome: existing.outcome },
        invocation: undefined,
      };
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
  if (existing) {
    const operation = yield* readPurchase(tx, tables, existing, existing.target);
    return {
      kind: "retained" as const,
      operation: { ...operation, outcome: "unresolved" as const },
      invocation,
    };
  }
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
  providerFacts: Pick<PurchaseIntegration<E>, "readSource" | "hasUnresolvedRequests">,
) {
  return yield* resolveCapturedSelectionAt(
    tx,
    tables,
    customer,
    operation,
    providerFacts,
    yield* DateTime.nowAsDate,
  );
});

export const resolveCapturedSelectionAt = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseTables,
  customer: CustomerRow,
  captured: PurchaseOperation | PurchaseRow,
  integration: Pick<PurchaseIntegration<E>, "readSource" | "hasUnresolvedRequests">,
  now: Date,
) {
  if (customer.removalId !== null || captured.customerId !== customer.id) {
    return yield* conflict("Customer lifecycle state changed.");
  }
  const facts = yield* readAssignmentSelection(tx, tables, customer, now);
  // Completion derives retained intent from the same rows used for selection.
  const operation =
    "requestedTransition" in captured
      ? captured
      : yield* Effect.try({
          try: () => {
            const sources = facts.assignmentStates
              .filter(({ assignment }) => assignment.id === captured.sourceAssignmentId)
              .map(({ assignment }) => assignment);
            return derivePurchase(
              captured,
              facts.versions.filter((row) => row.id === captured.planVersionId),
              sources,
              facts.versions.filter((row) => row.id === sources[0]?.planVersionId),
            );
          },
          catch: admissionEvidenceError,
        });
  const { requestedPlanId } = operation;
  if (requestedPlanId === null) return yield* invalidEvidence();
  return {
    kind: "selection" as const,
    customer,
    requestKey: operation.requestKey,
    requestedPlanId,
    operation,
    ...(yield* resolveSelection(
      tx,
      tables,
      integration,
      customer,
      requestedPlanId,
      now,
      facts,
      operation,
    )),
  };
});

const resolveSelection = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseTables,
  integration: Pick<PurchaseIntegration<E>, "readSource" | "hasUnresolvedRequests">,
  customer: CustomerRow,
  planId: string,
  now: Date,
  facts: Effect.Success<ReturnType<typeof readAssignmentSelection>>,
  captured?: PurchaseOperation,
) {
  const { versions, assignmentStates } = facts;
  const assignments = assignmentStates.map(({ assignment }) => assignment);
  const operations = yield* listPurchases(tx, tables, integration, customer.id, captured?.id);
  const openOperations: OpenOperation[] = [];
  for (const operation of operations) {
    const { hasUnresolvedRequests } = operation;
    if (
      operation.outcome === "unresolved" ||
      hasUnresolvedRequests ||
      (yield* Effect.try({
        try: () => {
          return hasAcceptedFuturePurchase(operation, assignments);
        },
        catch: admissionEvidenceError,
      }))
    ) {
      openOperations.push({ ...operation, hasUnresolvedRequests });
    }
  }
  const selection = yield* Effect.try({
    try: () =>
      selectClassifiedAdmission(versions, assignmentStates, openOperations, planId, now, captured),
    catch: admissionEvidenceError,
  });
  const { source, target, samePlan, sourceVersion, potentiallyConflictingOperations } = selection;
  const sourceFacts = source
    ? yield* integration.readSource(tx, customer.id, source, captured?.id)
    : undefined;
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
  const hasFuture = source !== undefined && source.acceptedFuturePurchaseId !== null;
  // Unknown paid cancellation state is not proof that selection is a no-op.
  const noOp =
    samePlan &&
    !hasFuture &&
    (sourceVersion?.amountMinor === null ||
      (sourceFacts?.kind === "bound" && sourceFacts.future.kind === "absent"));
  // @lat: [[subscriptions#Conflicting and future changes]]
  // Unresolved replacement work blocks competing changes, including same-Plan selection.
  if (
    potentiallyConflictingOperations.some((operation) => {
      if (operation.outcome === "scheduled" && !operation.hasUnresolvedRequests) return false;
      return true;
    })
  ) {
    return yield* conflict("Conflicting purchase work is unresolved.");
  }
  return { source, target, samePlan, noOp, sourceVersion, versions, assignmentStates };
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
  return selectClassifiedAdmission(
    versions,
    assignments.map((assignment) => ({ assignment, state: assignmentStateAt(assignment, now) })),
    operations,
    planId,
    now,
    captured,
  );
}

function selectClassifiedAdmission<Assignment extends PurchaseAssignment>(
  versions: readonly Version[],
  assignmentStates: readonly {
    readonly assignment: Assignment;
    readonly state: ReturnType<typeof assignmentStateAt>;
  }[],
  operations: readonly OpenOperation[],
  planId: string,
  now: Date,
  captured?: PurchaseOperation,
) {
  const live = assignmentStates.filter(({ state }) => state !== "ended");
  const sameAssignments = live.filter(
    ({ assignment }) => versionFor(versions, assignment.planVersionId).planId === planId,
  );
  if (
    sameAssignments.length > 1 ||
    sameAssignments.some(({ state }) => state === "future") ||
    operations.some((row) => versionFor(versions, row.planVersionId).planId === planId)
  ) {
    throw conflict("The Plan is occupied by scheduled or unresolved work.");
  }
  const current = sameAssignments[0]?.assignment;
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
      : live
          .filter(
            ({ assignment, state }) =>
              state === "current" &&
              versionFor(versions, assignment.planVersionId).groupId === target.groupId,
          )
          .map(({ assignment }) => assignment);
  if (sources.length > 1) throw invalidEvidence();
  let source = sources[0];
  // @lat: [[purchases#Reentry and replay]]
  // Only this admitted currency replacement may retain its terminated source.
  // New selection never searches ended history, and no successor is displaced.
  if (!source && captured && captured.sourceAssignmentId !== null) {
    const originalState = assignmentStates.find(
      ({ assignment }) => assignment.id === captured.sourceAssignmentId,
    );
    const original = originalState?.assignment;
    const originalVersion = original ? versionFor(versions, original.planVersionId) : undefined;
    if (
      captured.outcome === "unresolved" &&
      captured.requestedTransition === "selectPlan" &&
      captured.resultAssignmentId === null &&
      captured.hasBoundSource &&
      original !== undefined &&
      originalState?.state === "ended" &&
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
      !assignmentStates.some(
        ({ assignment: row }) =>
          row.sourceAssignmentId === original.id &&
          row.effectiveAt !== null &&
          row.endedAt?.getTime() !== row.effectiveAt.getTime(),
      ) &&
      !live.some(
        ({ assignment }) =>
          versionFor(versions, assignment.planVersionId).groupId === target.groupId,
      ) &&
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
      ({ assignment: row, state }) =>
        state === "future" &&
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
  return { source, target, samePlan, sourceVersion, potentiallyConflictingOperations };
}
