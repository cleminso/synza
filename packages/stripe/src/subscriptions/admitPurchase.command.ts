import { DateTime, Effect, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import {
  billingStorageErrorCode,
  billingTransaction,
  captureDestinations,
  resolveDestinations,
  CustomerError,
  SynzaError,
  findCustomer,
  PurchaseError,
  selectReadyVersions,
  validateCustomerId,
  assignmentStateAt,
  type PlanFields,
  type PurchaseInput,
  type CustomerRow,
} from "synza/effect";
import {
  CapturedIntentSchema,
  RetainedRequestsReadSchema,
  type CapturedIntent,
} from "../jazz/stripe.payloads.ts";
import type { PurchaseAssignment, PurchaseOperation, PurchaseTables } from "./purchase.storage.ts";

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

function decodeCapture(operation: PurchaseOperation) {
  return Schema.decodeUnknownEffect(CapturedIntentSchema)(operation.capturedIntent).pipe(
    Effect.mapError(invalidEvidence),
  );
}

type Version = PlanFields & { id: string };
type OpenOperation = PurchaseOperation & { hasUnresolvedRequests: boolean };

// @lat: [[subscriptions#Purchase occupancy]]
// Scheduling is a retained result. Only a verified retired target releases its
// fence; missing linkage is not proof that future work was cleared.
export function hasLiveScheduledAssignment(
  operation: PurchaseOperation,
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
  ) throw invalidEvidence();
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
export const resolvePurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  prepared: Effect.Success<ReturnType<typeof preparePurchase>>,
) {
  const { request, approvedOrigins, returnUrlBase } = prepared;
  const { requestKey } = request;
  const customer = yield* findCustomer(tx, tables.synza_customers, request.customerId);
  if (!customer) {
    return yield* new PurchaseError({ code: "NOT_FOUND", message: "Customer not found." });
  }
  // @lat: [[purchases#Reentry and replay]]
  // Resolve the key before current Catalog, occupancy, or relative destination capture.
  const bindings = yield* tx.all(
    tables.synza_stripe_subscription.where({ customerId: customer.id, requestKey }),
  );
  if (bindings.length > 1) return yield* invalidEvidence();
  const existing = bindings[0];
  if (existing) {
    const capture = yield* decodeCapture(existing);
    if (request.planId !== capture.planId) {
      return yield* conflict("Purchase intent differs from the retained request.");
    }
    const destinations = yield* Effect.try({
      try: () => resolveDestinations(request, capture.returnUrlBase, approvedOrigins),
      catch: (error) => (error instanceof PurchaseError ? error : invalidEvidence()),
    });
    if (
      destinations.successUrl !== capture.successUrl ||
      destinations.cancelUrl !== capture.cancelUrl
    ) {
      return yield* conflict("Purchase intent differs from the retained request.");
    }
    // Also validate the stored absolute forms, not only the caller's equivalent input.
    yield* Effect.try({
      try: () => resolveDestinations(capture, undefined, approvedOrigins),
      catch: (error) => (error instanceof PurchaseError ? error : invalidEvidence()),
    });
    return { kind: "retained" as const, customer, operation: existing, capturedIntent: capture };
  }
  // @lat: [[storage#Purchase admission]]
  // Capture and all admission predicates share authority acceptance. Expired access
  // does not release an assignment, and uncertain work does not release occupancy.
  if (customer.removalId !== null) {
    return yield* conflict("Customer removal is in progress.");
  }
  const destinations = yield* Effect.try({
    try: () => captureDestinations(request, returnUrlBase, approvedOrigins),
    catch: (error) => (error instanceof PurchaseError ? error : invalidEvidence()),
  });
  return {
    kind: "selection" as const,
    customer,
    requestKey,
    capturedIntent: { planId: request.planId, ...destinations },
    ...(yield* resolveSelection(tx, tables, customer, request.planId)),
  };
});

export const resolveCapturedSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  customer: CustomerRow,
  operation: PurchaseOperation,
  capturedIntent: CapturedIntent,
) {
  if (customer.removalId !== null || operation.requestKey === null || operation.customerId !== customer.id) {
    return yield* conflict("Customer lifecycle state changed.");
  }
  return {
    kind: "selection" as const,
    customer,
    requestKey: operation.requestKey,
    capturedIntent,
    ...(yield* resolveSelection(tx, tables, customer, capturedIntent.planId, operation)),
  };
});

const resolveSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  customer: CustomerRow,
  planId: string,
  captured?: PurchaseOperation,
) {
  const versions = yield* tx.all(tables.synza_products);
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ customerId: customer.id }));
  const operations = yield* tx.all(
    tables.synza_stripe_subscription.where({ customerId: customer.id }),
  );
  const now = yield* DateTime.nowAsDate;
  const openOperations: OpenOperation[] = [];
  for (const operation of operations) {
    if (operation.id === captured?.id) continue;
    const requests =
      operation.retainedRequests === null
        ? []
        : yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
            operation.retainedRequests,
          ).pipe(Effect.mapError(invalidEvidence));
    const hasUnresolvedRequests = requests.some((step) => step.outcome === "unresolved");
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
  const sourceOperations = source
    ? operations.filter(
        (row) =>
          row.outcome === "accepted" &&
          row.resultAssignmentId === source.id &&
          row.subscriptionId !== null,
      )
    : [];
  const sourceSubscriptionIds = new Set(
    sourceOperations.flatMap((row) => (row.subscriptionId ? [row.subscriptionId] : [])),
  );
  if (sourceSubscriptionIds.size > 1) return yield* invalidEvidence();
  const sourceOperation = sourceOperations.sort(
    (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
  )[0];
  const sourceVersion = source ? versionFor(versions, source.planVersionId) : undefined;
  if (sourceVersion && sourceVersion.amountMinor !== null && !sourceOperation?.subscriptionId) {
    return yield* invalidEvidence();
  }
  // @lat: [[subscriptions#Cross-currency replacement]]
  // A verified cancellation or attached schedule is future work even when
  // no separate local scheduled target exists.
  if (
    !samePlan &&
    sourceVersion?.amountMinor != null &&
    target.amountMinor !== null &&
    target.currency !== sourceVersion.currency &&
    source?.phase !== "ended" &&
    (sourceOperation?.cancelAtPeriodEnd === true || sourceOperation?.subscriptionScheduleId != null)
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
      (sourceOperation?.cancelAtPeriodEnd === false &&
        sourceOperation.subscriptionScheduleId === null));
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
        (sourceVersion?.amountMinor === null ||
          (sourceVersion !== undefined &&
            sourceVersion.amountMinor !== null &&
            upgrade.currency === sourceVersion.currency &&
            upgrade.billingInterval === sourceVersion.billingInterval &&
            upgrade.amountMinor > sourceVersion.amountMinor));
      return !preservesUpgrade;
    })
  ) {
    return yield* conflict("Conflicting purchase work is unresolved.");
  }
  return { source, target, samePlan, noOp, sourceVersion, sourceOperation };
});

type Selection = Extract<Effect.Success<ReturnType<typeof resolvePurchase>>, { kind: "selection" }>;

export function recordPurchase(
  tx: JazzTransaction,
  tables: PurchaseTables,
  selection: Selection,
  decision: {
    readonly now: Date;
    readonly outcome: "accepted" | "unresolved";
    readonly resultAssignmentId: string | null;
  },
) {
  return tx.insert(tables.synza_stripe_subscription, {
    customerId: selection.customer.id,
    requestKey: selection.requestKey,
    planVersionId: selection.target.id,
    requestedTransition: selection.samePlan && !selection.noOp ? "resume" : "selectPlan",
    capturedIntent: selection.capturedIntent,
    sourceAssignmentId: selection.source?.id ?? null,
    sourceSubscriptionId: selection.sourceOperation?.subscriptionId ?? null,
    resultAssignmentId: decision.resultAssignmentId,
    ...(decision.outcome === "accepted" ? { outcomeRecordedAt: decision.now } : {}),
    outcome: decision.outcome,
    recordedAt: decision.now,
    updatedAt: decision.now,
  });
}

/** Admit or replay purchase intent. This is not payment, scheduling, or activation acceptance. */
export const admitPurchase = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: PurchaseTables;
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins: readonly string[];
  },
  input: PurchaseInput,
) {
  const prepared = yield* preparePurchase(options, input);
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const resolved = yield* resolvePurchase(tx, options.tables, prepared);
      if (resolved.kind === "retained") {
        return result(resolved.operation, resolved.capturedIntent, true);
      }
      if (resolved.target.amountMinor !== null && !resolved.samePlan) {
        const mappings = yield* tx.all(
          options.tables.synza_stripe_product.where({ planVersionId: resolved.target.id }),
        );
        const mapping = mappings[0];
        if (
          mappings.length !== 1 ||
          !mapping?.mappingVerifiedAt ||
          !mapping.stripeProductId ||
          !mapping.stripePriceId ||
          !mapping.publicationScope
        )
          return yield* invalidEvidence();
      }
      const row = yield* recordPurchase(tx, options.tables, resolved, {
        now: yield* DateTime.nowAsDate,
        outcome: resolved.noOp ? "accepted" : "unresolved",
        resultAssignmentId: resolved.noOp ? (resolved.source?.id ?? null) : null,
      });
      return result(row, resolved.capturedIntent, false);
    }),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof PurchaseError
        ? error
        : new PurchaseError({
            code: error instanceof CustomerError ? error.code : billingStorageErrorCode(error),
            message: "The billing store did not confirm purchase admission.",
          }),
    ),
  );
});

function result(
  row: PurchaseOperation,
  capture: Effect.Success<ReturnType<typeof decodeCapture>>,
  replayed: boolean,
) {
  return {
    operationId: row.id,
    requestKey: row.requestKey,
    planVersionId: row.planVersionId,
    sourceAssignmentId: row.sourceAssignmentId,
    requestedTransition: row.requestedTransition,
    outcome: row.outcome,
    capturedIntent: capture,
    replayed,
  };
}

// @lat: [[subscriptions#Purchase occupancy]]
// Resolve logical occupancy against retained versions, including moved Groups.
function selectAdmission(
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
      captured.requestKey !== null &&
      captured.sourceSubscriptionId !== null &&
      original?.phase === "ended" &&
      assignmentStateAt(original, now) === "ended" &&
      original.effectiveAt !== null &&
      original.activationAcceptedAt !== null &&
      original.activationSequence !== null &&
      original.endSequence !== null &&
      original.endSequence > original.activationSequence &&
      original.endedAt !== null &&
      original.effectiveAt <= captured.recordedAt &&
      original.activationAcceptedAt <= captured.recordedAt &&
      captured.recordedAt < original.endedAt &&
      original.endedAt <= now &&
      originalVersion?.amountMinor != null &&
      target.amountMinor !== null &&
      originalVersion.planId !== target.planId &&
      originalVersion.currency !== null &&
      target.currency !== null &&
      originalVersion.currency !== target.currency &&
      target.groupId !== null &&
      originalVersion.groupId === target.groupId &&
      !live.some((row) => versionFor(versions, row.planVersionId).groupId === target.groupId) &&
      !operations.some((row) =>
        row.sourceAssignmentId === original.id ||
        versionFor(versions, row.planVersionId).groupId === target.groupId)
    ) source = original;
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
