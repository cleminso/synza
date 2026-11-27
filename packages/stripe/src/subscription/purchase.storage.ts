import { Effect, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";
import {
  SynzaError,
  type CustomerTables,
  type CustomerRow,
  type SubscriptionTables,
} from "synza/effect";
import { resolveCapturedSelection as resolveCoreCapturedSelection } from "../../../synza/src/subscription/purchaseAdmission.service.ts";
import type {
  PurchaseStore,
  PurchaseAssignmentFacts,
} from "../../../synza/src/subscription/purchaseIntegration.model.ts";
import {
  CapturedIntentSchema,
  RetainedRequestsReadSchema,
  type CapturedIntent,
} from "../jazz/stripe.payloads.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";

export type PurchaseOperation = {
  id: string;
  customerId: string;
  planVersionId: string;
  requestKey: string | null;
  requestedTransition: "selectPlan" | "resume";
  capturedIntent: unknown;
  outcome: "unresolved" | "scheduled" | "accepted" | "confirmedFailure" | "terminalUnpaid";
  outcomeReason: string | null;
  sourceAssignmentId: string | null;
  resultAssignmentId: string | null;
  subscriptionId: string | null;
  sourceSubscriptionId: string | null;
  checkoutSessionId: string | null;
  subscriptionScheduleId: string | null;
  cancelAtPeriodEnd: boolean | null;
  retainedRequests: unknown;
  appliedTerms: unknown;
  updatedAt: Date;
  recordedAt: Date;
};

type OperationInsert = {
  customerId: string;
  planVersionId: string;
  requestKey?: string | null;
  requestedTransition: PurchaseOperation["requestedTransition"];
  capturedIntent?: unknown;
  appliedTerms?: unknown;
  status?: Stripe.Subscription.Status | null;
  cancelAtPeriodEnd?: boolean | null;
  subscriptionScheduleId?: string | null;
  itemPeriods?: unknown;
  syncedAt?: Date | null;
  outcome: PurchaseOperation["outcome"];
  sourceAssignmentId?: string | null;
  resultAssignmentId?: string | null;
  outcomeRecordedAt?: Date | null;
  outcomeReason?: string | null;
  checkoutSessionId?: string | null;
  subscriptionId?: string | null;
  sourceSubscriptionId?: string | null;
  retainedRequests?: unknown;
  recordedAt: Date;
  updatedAt: Date;
};

export type PurchaseAssignment = {
  id: string;
  planVersionId: string;
  sourceAssignmentId: string | null;
  phase: "assigned" | "scheduled" | "ended";
  effectiveAt: Date | null;
  endedAt: Date | null;
  activationAcceptedAt: Date | null;
  activationSequence: bigint | null;
  endSequence: bigint | null;
};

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

function operationIdentityFacts(operation: PurchaseOperation) {
  return {
    id: operation.id,
    customerId: operation.customerId,
    planVersionId: operation.planVersionId,
    requestKey: operation.requestKey,
    requestedTransition: operation.requestedTransition,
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
      (operation.retainedRequests === null ||
        (Array.isArray(operation.retainedRequests) && operation.retainedRequests.length === 0)),
  };
}

export const purchaseOperationFacts = Effect.fnUntraced(function* (operation: PurchaseOperation) {
  const capturedIntent = yield* Schema.decodeUnknownEffect(CapturedIntentSchema)(
    operation.capturedIntent,
  ).pipe(Effect.mapError(incompletePurchaseEvidenceError));
  return { ...operationIdentityFacts(operation), capturedIntent };
});

const openOperationFacts = Effect.fnUntraced(function* (operation: PurchaseOperation) {
  const requests =
    operation.retainedRequests === null
      ? []
      : yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
          operation.retainedRequests,
        ).pipe(Effect.mapError(incompletePurchaseEvidenceError));
  return {
    ...operationIdentityFacts(operation),
    hasUnresolvedRequests: requests.some((step) => step.outcome === "unresolved"),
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
    readSource: (tx, customerId, source) =>
      readSourceOperation(tx, tables, customerId, source).pipe(
        Effect.map((operation) => ({
          hasBinding: operation?.subscriptionId != null,
          futureIntent:
            operation?.cancelAtPeriodEnd === true || operation?.subscriptionScheduleId != null
              ? ("present" as const)
              : operation?.cancelAtPeriodEnd === false && operation.subscriptionScheduleId === null
                ? ("none" as const)
                : ("unknown" as const),
        })),
        Effect.mapError(billingOperationError),
      ),
  };
}

export const resolveCapturedSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables & SubscriptionTables,
  customer: CustomerRow,
  operation: PurchaseOperation,
  capturedIntent: CapturedIntent,
) {
  return yield* resolveCoreCapturedSelection(
    tx,
    tables,
    customer,
    { ...operationIdentityFacts(operation), capturedIntent },
    capturedIntent,
    makePurchaseStore(tables),
  );
});
