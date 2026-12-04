import { Effect, Equal, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import { CustomerError, type CustomerRow } from "synza/customer";
import { publicBillingError, SynzaError } from "synza/error";
import {
  resolveCapturedSelection as resolveCoreCapturedSelection,
  purchaseStore,
  type SubscriptionTables,
  completePurchase as completeCorePurchase,
  completeAssignmentLifecycle as completeCoreAssignmentLifecycle,
} from "synza/subscription";
import type { PurchaseAssignmentFacts } from "synza/subscription";

import {
  readPurchaseOperations,
  acceptedCreators,
  type PurchaseOwnership,
  type PurchaseReaderTables,
  type PurchaseOperation,
} from "#purchases/readState.ts";
import { readAppliedItem, readPreparedSource } from "#purchases/sourceFacts.ts";

// Preserve private completion distinctions until the adapter has finished its
// recovery decisions. Only this integration boundary projects public errors.
export const completePurchase = <E>(...args: Parameters<typeof completeCorePurchase<E>>) =>
  completeCorePurchase(...args).pipe(
    Effect.catchTag("CompletionConflict", () =>
      Effect.fail(
        new SynzaError({
          code: "CONFLICT",
          message: "Purchase eligibility changed.",
        }),
      ),
    ),
    Effect.catchTag("CompletionEvidenceInvalid", () =>
      Effect.fail(
        new SynzaError({
          code: "OUTCOME_UNKNOWN",
          message: "Stripe did not establish qualifying purchase completion evidence.",
        }),
      ),
    ),
  );

export const completeAssignmentLifecycle = <E>(
  ...args: Parameters<typeof completeCoreAssignmentLifecycle<E>>
) =>
  completeCoreAssignmentLifecycle(...args).pipe(
    Effect.catchTag("CompletionConflict", () =>
      Effect.fail(
        new SynzaError({
          code: "CONFLICT",
          message: "Subscription eligibility changed.",
        }),
      ),
    ),
    Effect.catchTag("CompletionEvidenceInvalid", () =>
      Effect.fail(
        new SynzaError({
          code: "OUTCOME_UNKNOWN",
          message: "Stripe did not establish supported subscription reconciliation evidence.",
        }),
      ),
    ),
  );

export { readPurchaseOperations, type PurchaseOperation } from "#purchases/readState.ts";
export const clearPurchaseAction = {
  pendingFirstAttemptAt: null,
  pendingSenderRevision: null,
  pendingKind: null,
  pendingSuccessUrl: null,
  pendingCancelUrl: null,
  pendingTargetId: null,
  pendingSourcePhase: null,
} as const;

// @lat: [[subscriptions#Purchase occupancy]]
// A retained sender occupies its captured version independently of core outcome.
export const occupiedPlanVersions = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseReaderTables,
  customerId: string,
) {
  const rows = yield* readPurchaseOperations(tx, tables, { customerId }).pipe(
    Effect.mapError(
      () =>
        new CustomerError({
          code: "OUTCOME_UNKNOWN",
          message: "Original purchase evidence is invalid.",
        }),
    ),
  );
  const versions: string[] = [];
  for (const row of rows) {
    const sender = yield* Effect.try({
      try: () => readPurchaseSender(row),
      catch: () =>
        new CustomerError({
          code: "OUTCOME_UNKNOWN",
          message: "Original purchase action evidence is invalid.",
        }),
    });
    if (sender !== undefined) versions.push(row.planVersionId);
  }
  return versions;
});
type PendingInputs = Pick<
  PurchaseOperation,
  | "pendingKind"
  | "pendingSuccessUrl"
  | "pendingCancelUrl"
  | "pendingTargetId"
  | "pendingSourcePhase"
>;
export const samePendingInputs = (left: PendingInputs, right: PendingInputs) =>
  left.pendingKind === right.pendingKind &&
  left.pendingSuccessUrl === right.pendingSuccessUrl &&
  left.pendingCancelUrl === right.pendingCancelUrl &&
  left.pendingTargetId === right.pendingTargetId &&
  Equal.equals(left.pendingSourcePhase, right.pendingSourcePhase);
const uuid = Schema.is(Schema.String.check(Schema.isUUID()));
export function purchaseActionRequestId(
  operation: Pick<PurchaseOperation, "id">,
  kind: NonNullable<PurchaseOperation["pendingKind"]>,
) {
  if (!uuid(operation.id)) throw incompletePurchaseEvidenceError();
  return `synza:purchase:v1:${operation.id.toLowerCase()}:${kind}`;
}
export function readPurchaseSender(
  row: Pick<
    PurchaseOperation,
    "id" | "pendingKind" | "pendingFirstAttemptAt" | "pendingSenderRevision"
  >,
) {
  if (row.pendingKind === null) {
    if (row.pendingFirstAttemptAt !== null || row.pendingSenderRevision !== null)
      throw incompletePurchaseEvidenceError();
    return undefined;
  }
  if (
    !(row.pendingFirstAttemptAt instanceof Date) ||
    !Number.isFinite(row.pendingFirstAttemptAt.getTime()) ||
    (row.pendingSenderRevision !== null && !uuid(row.pendingSenderRevision))
  )
    throw incompletePurchaseEvidenceError();
  return {
    requestId: purchaseActionRequestId(row, row.pendingKind),
    firstAttemptAt: row.pendingFirstAttemptAt,
    senderRevision: row.pendingSenderRevision,
  };
}
const phases = ["scheduleReleased", "cancellationCleared", "cardCollectionConfigured"] as const;
export type PaidClearancePhase = (typeof phases)[number];
export const clearanceReached = (
  operation: Pick<PurchaseOperation, "clearancePhase">,
  phase: PaidClearancePhase,
) =>
  operation.clearancePhase !== null &&
  phases.indexOf(operation.clearancePhase) >= phases.indexOf(phase);
export const readPurchaseActionIdentity = (operation: PurchaseOwnership) =>
  Effect.try({
    try: () => {
      const base = readPurchaseSender(operation);
      if (!base) {
        const leftover = Object.keys(clearPurchaseAction).find(
          (key) => operation[key as keyof typeof clearPurchaseAction] !== null,
        );
        if (leftover)
          throw new SynzaError({
            code: "OUTCOME_UNKNOWN",
            message: `An empty purchase sender retains ${leftover}.`,
          });
        return undefined;
      }
      const kind = operation.pendingKind;
      if (!kind || !operation.accountId || operation.livemode === null)
        throw incompletePurchaseEvidenceError();
      const step = kind === "checkout" ? undefined : kind;
      const observedResourceId =
        kind === "checkout"
          ? (operation.checkoutSessionId ?? undefined)
          : kind === "createSubscription"
            ? (operation.subscriptionId ?? undefined)
            : kind === "upgrade"
              ? (operation.upgradeInvoiceId ?? undefined)
              : kind === "createSchedule" && operation.scheduleCreated
                ? (operation.originalScheduleId ?? undefined)
                : kind === "updateSchedule" && operation.scheduleUpdated
                  ? (operation.originalScheduleId ?? undefined)
                  : kind === "cancelAtPeriodEnd" && operation.sourceCancellationConfirmed
                    ? (operation.sourceSubscriptionId ?? undefined)
                    : undefined;
      return {
        ...base,
        step,
        accountId: operation.accountId,
        livemode: operation.livemode,
        targetResourceId:
          kind === "checkout" || kind === "createSchedule" || kind === "createSubscription"
            ? undefined
            : kind === "updateSchedule"
              ? (operation.originalScheduleId ?? undefined)
              : kind === "releaseSchedule"
                ? (operation.pendingTargetId ?? undefined)
                : (operation.sourceSubscriptionId ?? undefined),
        observedResourceId,
      };
    },
    catch: (error) => (error instanceof SynzaError ? error : incompletePurchaseEvidenceError()),
  });
export type PurchaseActionIdentity = NonNullable<
  Effect.Success<ReturnType<typeof readPurchaseActionIdentity>>
>;
export type OperationCorrelation = Pick<
  PurchaseOperation,
  | "accountId"
  | "livemode"
  | "upgradeInvoiceId"
  | "originalScheduleId"
  | "scheduleCreated"
  | "scheduleUpdated"
  | "sourceCancellationConfirmed"
>;
type CorrelationRequest = Pick<
  PurchaseActionIdentity,
  "requestId" | "step" | "accountId" | "livemode" | "observedResourceId"
>;
export function assertOperationCorrelation(
  operation: OperationCorrelation & Pick<PurchaseOperation, "sourceSubscriptionId">,
  request?: CorrelationRequest,
) {
  if (
    (operation.accountId !== null && !operation.accountId) ||
    (operation.accountId === null) !== (operation.livemode === null) ||
    ((operation.scheduleCreated || operation.scheduleUpdated) && !operation.originalScheduleId) ||
    ((operation.upgradeInvoiceId ||
      operation.originalScheduleId ||
      operation.sourceCancellationConfirmed ||
      request) &&
      !operation.accountId) ||
    ((operation.upgradeInvoiceId ||
      operation.originalScheduleId ||
      operation.sourceCancellationConfirmed) &&
      !operation.sourceSubscriptionId)
  )
    throw incompletePurchaseEvidenceError();
  if (!request) return;
  if (request.accountId !== operation.accountId || request.livemode !== operation.livemode)
    throw incompletePurchaseEvidenceError();
  const result =
    request.step === "upgrade"
      ? ([operation.upgradeInvoiceId !== null, operation.upgradeInvoiceId] as const)
      : request.step === "createSchedule"
        ? ([operation.scheduleCreated, operation.originalScheduleId] as const)
        : request.step === "updateSchedule"
          ? ([operation.scheduleUpdated, operation.originalScheduleId] as const)
          : request.step === "cancelAtPeriodEnd"
            ? ([operation.sourceCancellationConfirmed, operation.sourceSubscriptionId] as const)
            : undefined;
  if (
    result &&
    ((result[0] && request.observedResourceId !== result[1]) ||
      (request.observedResourceId !== undefined &&
        (!result[0] || !result[1] || request.observedResourceId !== result[1])))
  )
    throw incompletePurchaseEvidenceError();
}
export const checkOperationCorrelation = (
  operation: Parameters<typeof assertOperationCorrelation>[0],
  request?: CorrelationRequest,
) =>
  Effect.try({
    try: () => assertOperationCorrelation(operation, request),
    catch: incompletePurchaseEvidenceError,
  });
export function assertOperationScope(
  operation: Parameters<typeof assertOperationCorrelation>[0],
  scope: { readonly accountId: string; readonly livemode: boolean },
) {
  assertOperationCorrelation(operation);
  if (operation.accountId !== scope.accountId || operation.livemode !== scope.livemode)
    throw incompletePurchaseEvidenceError();
}
export function verifiedPaidRequestCorrelation(
  operation: Parameters<typeof assertOperationCorrelation>[0],
  request: CorrelationRequest,
  observedResourceId: string,
): Partial<Omit<OperationCorrelation, "accountId" | "livemode">> {
  assertOperationScope(operation, request);
  if (!request.accountId || !observedResourceId) throw incompletePurchaseEvidenceError();
  const changes: Partial<Omit<OperationCorrelation, "accountId" | "livemode">> =
    request.step === "upgrade"
      ? { upgradeInvoiceId: observedResourceId }
      : request.step === "cancelAtPeriodEnd"
        ? { sourceCancellationConfirmed: true }
        : request.step === "createSchedule"
          ? { originalScheduleId: observedResourceId, scheduleCreated: true }
          : request.step === "updateSchedule"
            ? { originalScheduleId: observedResourceId, scheduleUpdated: true }
            : {};
  if (request.step === "cancelAtPeriodEnd" && operation.sourceSubscriptionId !== observedResourceId)
    throw incompletePurchaseEvidenceError();
  for (const key of Object.keys(changes) as (keyof typeof changes)[])
    if (operation[key] !== null && operation[key] !== false && operation[key] !== changes[key])
      throw incompletePurchaseEvidenceError();
  return changes;
}
export function retireAcceptedAction(
  operation: OperationCorrelation &
    Pick<
      PurchaseOperation,
      | "sourceSubscriptionId"
      | "pendingKind"
      | "pendingSenderRevision"
      | "outcome"
      | "terminalReason"
    >,
) {
  assertOperationCorrelation(operation);
  if (
    !["accepted", "scheduled", "closedWithoutActivation"].includes(operation.outcome) ||
    (operation.pendingKind !== null && operation.pendingSenderRevision === null)
  )
    return {};
  return { ...clearPurchaseAction, clearancePhase: null };
}

export type PurchaseAssignment = PurchaseAssignmentFacts;

type Mapping = {
  id: string;
  planVersionId: string;
  stripeProductId: string | null;
  stripePriceId: string | null;
  mappingVerifiedAt: Date | null;
  publicationScope: string | null;
};

export type PurchaseTables = PurchaseReaderTables & {
  synza_stripe_product: TableProxy<Mapping, unknown> & {
    where(filter: { planVersionId: string }): QueryBuilder<Mapping>;
  };
};

export const incompletePurchaseEvidenceError = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Purchase evidence is incomplete.",
  });

// @lat: [[stripeSchema#Stripe tables#Plan version mapping]]
// Expected Price comes from the exact accepted version in its captured scope.
export const readMappedAppliedTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<PurchaseTables, "synza_stripe_product">,
  operation: Pick<
    PurchaseOperation,
    "planVersionId" | "accountId" | "livemode" | "appliedSubscriptionItemId"
  >,
) {
  const item = yield* Effect.try({
    try: () => readAppliedItem(operation, true),
    catch: incompletePurchaseEvidenceError,
  });
  const mappings = yield* tx.all(
    tables.synza_stripe_product.where({ planVersionId: operation.planVersionId }),
  );
  const mapping = mappings[0];
  if (
    !operation.accountId ||
    operation.livemode === null ||
    mappings.length !== 1 ||
    !mapping?.mappingVerifiedAt ||
    !mapping.stripeProductId ||
    !mapping.stripePriceId ||
    mapping.publicationScope !== `${operation.accountId}:${operation.livemode}`
  )
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  return {
    applied: { ...item, priceId: mapping.stripePriceId },
    mapping: { ...mapping, publicationScope: mapping.publicationScope },
  };
});

export const readPurchaseSource = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operation: PurchaseOperation,
) {
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: operation.customerId }),
  );
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  const rows = yield* readPurchaseOperations(tx, tables, { customerId: operation.customerId });
  const owners = acceptedCreators(rows, source?.id ?? "");
  const owner = owners[0];
  if (
    !source ||
    !operation.sourceSubscriptionId ||
    owners.length !== 1 ||
    !owner ||
    owner.subscriptionId !== operation.sourceSubscriptionId ||
    owner.planVersionId !== source.planVersionId
  )
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "The accepted source assignment owner is missing or ambiguous.",
      }),
    );
  const { applied, mapping } = yield* readMappedAppliedTerms(tx, tables, owner);
  return { owner, applied, mapping };
});
export const readPreparedPurchaseSource = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operation: PurchaseOperation,
) {
  const { owner, applied } = yield* readPurchaseSource(tx, tables, operation);
  const prepared = yield* Effect.try({
    try: () => readPreparedSource(operation, true),
    catch: incompletePurchaseEvidenceError,
  });
  return {
    ...prepared,
    operationId: owner.id,
    itemId: applied.subscriptionItemId,
    priceId: applied.priceId,
  };
});

export const readSourceOperation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  customerId: string,
  source: PurchaseAssignmentFacts,
) {
  const rows = yield* readPurchaseOperations(tx, tables, { resultAssignmentId: source.id });
  if (rows.some((row) => row.customerId !== customerId))
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  const creators = acceptedCreators(rows, source.id);
  if (creators.length > 1) return yield* Effect.fail(incompletePurchaseEvidenceError());
  const operations = creators.filter((row) => row.subscriptionId !== null);
  if (operations.some((row) => row.planVersionId !== source.planVersionId))
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  for (const operation of operations) {
    yield* Effect.try({
      try: () => readPurchaseSender(operation),
      catch: incompletePurchaseEvidenceError,
    });
    yield* checkOperationCorrelation(operation);
  }
  return operations[0];
});

export function makePurchaseStore(tables: PurchaseTables) {
  return {
    hasUnresolvedRequests: Effect.fnUntraced(function* (tx: JazzTransaction, operationId: string) {
      const rows = yield* tx.all(
        tables.synza_stripe_subscription.where({ purchaseId: operationId }),
      );
      if (rows.length > 1) return yield* Effect.fail(incompletePurchaseEvidenceError());
      const row = rows[0];
      return (
        row !== undefined &&
        (yield* Effect.try({
          try: () => readPurchaseSender({ ...row, id: operationId }) !== undefined,
          catch: incompletePurchaseEvidenceError,
        }))
      );
    }, Effect.mapError(publicBillingError)),
    readSource: Effect.fnUntraced(function* (
      tx: JazzTransaction,
      customerId: string,
      source: PurchaseAssignmentFacts,
      reentryOperationId: string | undefined,
    ) {
      const operation = yield* readSourceOperation(tx, tables, customerId, source);
      let futureIntentOwnerId: string | undefined;
      if (
        reentryOperationId !== undefined &&
        operation?.cancelAtPeriodEnd === true &&
        operation.subscriptionScheduleId === null
      ) {
        const rows = yield* readPurchaseOperations(tx, tables, { id: reentryOperationId });
        const original = rows[0];
        if (original) {
          yield* checkOperationCorrelation(original);
          yield* Effect.try({
            try: () => readPurchaseSender(original),
            catch: incompletePurchaseEvidenceError,
          });
        }
        const mappings = yield* tx.all(
          tables.synza_stripe_product.where({ planVersionId: source.planVersionId }),
        );
        // @lat: [[subscriptions#Cross-currency replacement]]
        // Only this captured operation's exact retained cancellation candidate
        // can explain observed future work. Unresolved is not verified evidence:
        // provider continuation must independently establish its result.
        if (
          rows.length === 1 &&
          original?.outcome === "unresolved" &&
          original.customerId === customerId &&
          original.sourceAssignmentId === source.id &&
          original.sourceSubscriptionId === operation.subscriptionId &&
          ((original.pendingKind === "cancelAtPeriodEnd" &&
            original.pendingSenderRevision !== null) ||
            (original.pendingKind === null && original.sourceCancellationConfirmed)) &&
          mappings.length === 1 &&
          mappings[0]?.publicationScope === `${original.accountId}:${original.livemode}`
        )
          futureIntentOwnerId = original.id;
      }
      return {
        hasBinding: operation?.subscriptionId != null,
        futureIntentOwnerId,
        futureIntent:
          operation?.cancelAtPeriodEnd === true || operation?.subscriptionScheduleId != null
            ? ("present" as const)
            : operation?.cancelAtPeriodEnd === false && operation.subscriptionScheduleId === null
              ? ("none" as const)
              : ("unknown" as const),
      };
    }, Effect.mapError(publicBillingError)),
  };
}

export const resolveCapturedSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables & SubscriptionTables,
  customer: CustomerRow,
  operation: PurchaseOperation,
) {
  return yield* resolveCoreCapturedSelection(
    tx,
    tables,
    customer,
    operation,
    purchaseStore(tables, makePurchaseStore(tables)),
  );
});

export const purchaseCompletionStore = (tables: PurchaseTables) =>
  purchaseStore(tables, makePurchaseStore(tables));
