import { Effect, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import type { CustomerTables, CustomerRow } from "synza/customer";
import { billingOperationError, SynzaError } from "synza/error";
import {
  resolveCapturedSelection as resolveCoreCapturedSelection,
  type SubscriptionTables,
} from "synza/subscription";
import type { PurchaseStore, PurchaseAssignmentFacts } from "synza/subscription";

import type {
  SynzaStripeSubscription,
  SynzaStripeSubscriptionInsert,
} from "#jazz/managed-app/jazz.generated.ts";

import { readAppliedTerms, readPreparedSource } from "./subscriptionFacts.ts";

export type PurchaseOperation = SynzaStripeSubscription;
type OperationInsert = SynzaStripeSubscriptionInsert;
export const clearPurchaseAction = {
  pendingRequestId: null,
  pendingFirstAttemptAt: null,
  pendingSenderRevision: null,
  pendingActionKind: null,
  pendingTargetId: null,
  pendingSuccessUrl: null,
  pendingCancelUrl: null,
  pendingProrationSecond: null,
  pendingSourcePhase: null,
} as const;
const uuid = Schema.is(Schema.String.check(Schema.isUUID()));
export function readPurchaseSender(
  row: Pick<
    PurchaseOperation,
    "pendingRequestId" | "pendingFirstAttemptAt" | "pendingSenderRevision"
  >,
) {
  if (row.pendingRequestId === null) {
    if (row.pendingFirstAttemptAt !== null || row.pendingSenderRevision !== null)
      throw incompletePurchaseEvidenceError();
    return undefined;
  }
  if (
    !uuid(row.pendingRequestId) ||
    !(row.pendingFirstAttemptAt instanceof Date) ||
    !Number.isFinite(row.pendingFirstAttemptAt.getTime()) ||
    (row.pendingSenderRevision !== null && !uuid(row.pendingSenderRevision))
  )
    throw incompletePurchaseEvidenceError();
  return {
    requestId: row.pendingRequestId,
    firstAttemptAt: row.pendingFirstAttemptAt,
    senderRevision: row.pendingSenderRevision,
  };
}
const phases = ["scheduleReleased", "cancellationCleared", "cardCollectionConfigured"] as const;
export const clearanceReached = (
  operation: Pick<PurchaseOperation, "clearancePhase">,
  phase: NonNullable<PurchaseOperation["clearancePhase"]>,
) =>
  operation.clearancePhase !== null &&
  phases.indexOf(operation.clearancePhase) >= phases.indexOf(phase);
export const readPurchaseActionIdentity = (operation: PurchaseOperation) =>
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
      const kind = operation.pendingActionKind;
      if (!kind || !operation.accountId || operation.livemode === null)
        throw incompletePurchaseEvidenceError();
      const step = kind === "checkout" ? undefined : kind;
      const observedResourceId =
        kind === "checkout"
          ? (operation.checkoutSessionId ?? undefined)
          : kind === "upgrade"
            ? (operation.upgradeInvoiceId ?? undefined)
            : kind === "createSchedule"
              ? (operation.originalScheduleId ?? undefined)
              : kind === "updateSchedule" && operation.scheduleUpdateRequestId
                ? (operation.originalScheduleId ?? undefined)
                : kind === "cancelAtPeriodEnd" && operation.sourceCancellationRequestId
                  ? (operation.sourceSubscriptionId ?? undefined)
                  : undefined;
      return {
        ...base,
        step,
        accountId: operation.accountId,
        livemode: operation.livemode,
        targetResourceId:
          kind === "checkout" || kind === "createSchedule"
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
  | "upgradeRequestId"
  | "upgradeInvoiceId"
  | "originalScheduleId"
  | "scheduleCreateRequestId"
  | "scheduleUpdateRequestId"
  | "sourceCancellationRequestId"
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
    (operation.upgradeRequestId === null) !== (operation.upgradeInvoiceId === null) ||
    ((operation.scheduleCreateRequestId || operation.scheduleUpdateRequestId) &&
      !operation.originalScheduleId) ||
    ((operation.upgradeRequestId ||
      operation.originalScheduleId ||
      operation.sourceCancellationRequestId ||
      request) &&
      !operation.accountId) ||
    ((operation.upgradeRequestId ||
      operation.originalScheduleId ||
      operation.sourceCancellationRequestId) &&
      !operation.sourceSubscriptionId)
  )
    throw incompletePurchaseEvidenceError();
  if (!request) return;
  if (request.accountId !== operation.accountId || request.livemode !== operation.livemode)
    throw incompletePurchaseEvidenceError();
  const result =
    request.step === "upgrade"
      ? [operation.upgradeRequestId, operation.upgradeInvoiceId]
      : request.step === "createSchedule"
        ? [operation.scheduleCreateRequestId, operation.originalScheduleId]
        : request.step === "updateSchedule"
          ? [operation.scheduleUpdateRequestId, operation.originalScheduleId]
          : request.step === "cancelAtPeriodEnd"
            ? [operation.sourceCancellationRequestId, operation.sourceSubscriptionId]
            : undefined;
  if (
    result &&
    ((result[0] !== null && result[0] !== request.requestId) ||
      (result[0] !== null && request.observedResourceId !== result[1]) ||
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
export function prepareOperationScope(
  operation: Parameters<typeof assertOperationCorrelation>[0],
  scope: { readonly accountId: string; readonly livemode: boolean },
) {
  assertOperationCorrelation(operation);
  if (
    operation.accountId !== null &&
    (operation.accountId !== scope.accountId || operation.livemode !== scope.livemode)
  )
    throw incompletePurchaseEvidenceError();
  return { accountId: scope.accountId, livemode: scope.livemode };
}
export function verifiedPaidRequestCorrelation(
  operation: Parameters<typeof assertOperationCorrelation>[0],
  request: CorrelationRequest,
  observedResourceId: string,
): Partial<OperationCorrelation> {
  const scope = prepareOperationScope(operation, request);
  if (!request.accountId || !observedResourceId) throw incompletePurchaseEvidenceError();
  const changes: Partial<OperationCorrelation> =
    request.step === "upgrade"
      ? { upgradeRequestId: request.requestId, upgradeInvoiceId: observedResourceId }
      : request.step === "cancelAtPeriodEnd"
        ? { sourceCancellationRequestId: request.requestId }
        : request.step === "createSchedule"
          ? { originalScheduleId: observedResourceId, scheduleCreateRequestId: request.requestId }
          : request.step === "updateSchedule"
            ? { originalScheduleId: observedResourceId, scheduleUpdateRequestId: request.requestId }
            : {};
  if (request.step === "cancelAtPeriodEnd" && operation.sourceSubscriptionId !== observedResourceId)
    throw incompletePurchaseEvidenceError();
  for (const key of Object.keys(changes) as (keyof OperationCorrelation)[])
    if (operation[key] !== null && operation[key] !== changes[key])
      throw incompletePurchaseEvidenceError();
  return { ...scope, ...changes };
}
export function retireAcceptedAction(
  operation: OperationCorrelation &
    Pick<
      PurchaseOperation,
      "sourceSubscriptionId" | "pendingRequestId" | "pendingSenderRevision" | "outcome"
    >,
) {
  assertOperationCorrelation(operation);
  if (
    !["accepted", "scheduled", "closedWithoutActivation"].includes(operation.outcome) ||
    (operation.pendingRequestId !== null && operation.pendingSenderRevision === null)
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

export type PurchaseTables = Pick<CustomerTables, "synza_customers" | "synza_products"> & {
  synza_subscriptions: TableProxy<PurchaseAssignment, unknown> & {
    where(filter: { customerId: string }): QueryBuilder<PurchaseAssignment>;
  };
  synza_stripe_subscription: TableProxy<PurchaseOperation, OperationInsert> & {
    where(
      filter: { id: string } | { customerId: string } | { customerId: string; requestKey: string },
    ): QueryBuilder<PurchaseOperation>;
  };
  synza_stripe_product: TableProxy<Mapping, unknown> & {
    where(filter: { planVersionId: string }): QueryBuilder<Mapping>;
  };
};

export const incompletePurchaseEvidenceError = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Purchase evidence is incomplete.",
  });

export const readPurchaseSource = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<PurchaseTables, "synza_stripe_subscription" | "synza_subscriptions">,
  operation: PurchaseOperation,
) {
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: operation.customerId }),
  );
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  const rows = yield* tx.all(
    tables.synza_stripe_subscription.where({ customerId: operation.customerId }),
  );
  const aliases = rows.filter(
    (row) =>
      row.outcome === "accepted" &&
      row.resultAssignmentId === source?.id &&
      row.subscriptionId === operation.sourceSubscriptionId,
  );
  const owners = aliases.filter(
    (row) => row.requestedTransition === "selectPlan" && row.sourceAssignmentId !== source?.id,
  );
  const owner = owners[0];
  if (
    !source ||
    !operation.sourceSubscriptionId ||
    owners.length !== 1 ||
    !owner ||
    aliases.some((row) => row.planVersionId !== source.planVersionId)
  )
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "The accepted source assignment owner is missing or ambiguous.",
      }),
    );
  const applied = yield* Effect.try({
    try: () => {
      const terms = readAppliedTerms(owner, true);
      if (
        aliases.some((row) => {
          const alias = readAppliedTerms(row, true);
          return (
            alias.subscriptionItemId !== terms.subscriptionItemId || alias.priceId !== terms.priceId
          );
        })
      )
        throw incompletePurchaseEvidenceError();
      return terms;
    },
    catch: incompletePurchaseEvidenceError,
  });
  return { owner, applied };
});
export const readPreparedPurchaseSource = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<PurchaseTables, "synza_stripe_subscription" | "synza_subscriptions">,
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

function operationIdentityFacts(operation: PurchaseOperation) {
  return {
    id: operation.id,
    customerId: operation.customerId,
    planVersionId: operation.planVersionId,
    requestKey: operation.requestKey,
    requestedTransition: operation.requestedTransition,
    requestedPlanId: operation.requestedPlanId,
    outcome: operation.outcome,
    sourceAssignmentId: operation.sourceAssignmentId,
    resultAssignmentId: operation.resultAssignmentId,
    recordedAt: operation.recordedAt,
    hasBoundSource: operation.sourceSubscriptionId !== null,
    localOnly:
      operation.requestedTransition === "selectPlan" &&
      operation.subscriptionId === null &&
      operation.sourceSubscriptionId === null &&
      operation.checkoutSessionId === null &&
      operation.subscriptionScheduleId === null &&
      operation.pendingRequestId === null,
  };
}

export const purchaseOperationFacts = Effect.fnUntraced(function* (operation: PurchaseOperation) {
  yield* checkOperationCorrelation(operation);
  return operationIdentityFacts(operation);
});

const openOperationFacts = Effect.fnUntraced(function* (operation: PurchaseOperation) {
  const action = yield* Effect.try({
    try: () => readPurchaseSender(operation),
    catch: incompletePurchaseEvidenceError,
  });
  yield* checkOperationCorrelation(operation);
  return {
    ...operationIdentityFacts(operation),
    hasUnresolvedRequests: action !== undefined,
  };
});

export const readSourceOperation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  customerId: string,
  source: PurchaseAssignmentFacts,
) {
  const operations = (yield* tx.all(tables.synza_stripe_subscription.where({ customerId }))).filter(
    (row) =>
      row.outcome === "accepted" &&
      row.resultAssignmentId === source.id &&
      row.subscriptionId !== null,
  );
  if (new Set(operations.map((row) => row.subscriptionId)).size > 1)
    return yield* Effect.fail(incompletePurchaseEvidenceError());
  for (const operation of operations) {
    yield* Effect.try({
      try: () => readPurchaseSender(operation),
      catch: incompletePurchaseEvidenceError,
    });
    yield* checkOperationCorrelation(operation);
  }
  return operations.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
});

export function makePurchaseStore(tables: PurchaseTables): PurchaseStore<SynzaError> {
  return {
    find: (tx, customerId, requestKey) =>
      tx.all(tables.synza_stripe_subscription.where({ customerId, requestKey })).pipe(
        Effect.flatMap((rows) => Effect.forEach(rows, purchaseOperationFacts)),
        Effect.mapError(billingOperationError),
      ),
    list: (tx, customerId, excludedOperationId) =>
      tx.all(tables.synza_stripe_subscription.where({ customerId })).pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows.filter((row) => row.id !== excludedOperationId),
            openOperationFacts,
          ),
        ),
        Effect.mapError(billingOperationError),
      ),
    readSource: Effect.fnUntraced(function* (tx, customerId, source, reentryOperationId) {
      const operation = yield* readSourceOperation(tx, tables, customerId, source);
      let futureIntentOwnerId: string | undefined;
      if (
        reentryOperationId !== undefined &&
        operation?.cancelAtPeriodEnd === true &&
        operation.subscriptionScheduleId === null
      ) {
        const rows = yield* tx.all(
          tables.synza_stripe_subscription.where({ id: reentryOperationId }),
        );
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
          ((original.pendingActionKind === "cancelAtPeriodEnd" &&
            original.pendingSenderRevision !== null) ||
            (original.pendingRequestId === null &&
              original.sourceCancellationRequestId !== null)) &&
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
    }, Effect.mapError(billingOperationError)),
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
    operationIdentityFacts(operation),
    makePurchaseStore(tables),
  );
});
