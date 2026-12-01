import { Effect, Predicate, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { CustomerTables, CustomerRow } from "synza/customer";
import { billingOperationError, SynzaError } from "synza/error";
import {
  resolveCapturedSelection as resolveCoreCapturedSelection,
  type SubscriptionTables,
} from "synza/subscription";
import type { PurchaseStore, PurchaseAssignmentFacts } from "synza/subscription";

import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { RetainedRequestsReadSchema } from "#jazz/stripe.payloads.ts";

import { checkOperationCorrelation, type OperationCorrelation } from "./acceptedRequestEvidence.ts";
import type { AppliedColumns, PeriodColumns, PreparedSourceColumns } from "./subscriptionFacts.ts";

export type PurchaseOperation = AppliedColumns &
  PeriodColumns &
  PreparedSourceColumns &
  OperationCorrelation & {
    id: string;
    customerId: string;
    planVersionId: string;
    requestKey: string | null;
    requestedTransition: "selectPlan" | "resume";
    requestedPlanId: string | null;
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
    status: Stripe.Subscription.Status | null;
    updatedAt: Date;
    recordedAt: Date;
  };

type OperationInsert = Partial<
  AppliedColumns & PeriodColumns & PreparedSourceColumns & OperationCorrelation
> & {
  customerId: string;
  planVersionId: string;
  requestKey?: string | null;
  requestedTransition: PurchaseOperation["requestedTransition"];
  requestedPlanId?: string | null;
  status?: Stripe.Subscription.Status | null;
  cancelAtPeriodEnd?: boolean | null;
  subscriptionScheduleId?: string | null;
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
      (operation.retainedRequests === null ||
        (Array.isArray(operation.retainedRequests) && operation.retainedRequests.length === 0)),
  };
}

export const purchaseOperationFacts = Effect.fnUntraced(function* (operation: PurchaseOperation) {
  yield* checkOperationCorrelation(operation);
  return operationIdentityFacts(operation);
});

const openOperationFacts = Effect.fnUntraced(function* (operation: PurchaseOperation) {
  const requests =
    operation.retainedRequests === null
      ? []
      : yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
          operation.retainedRequests,
        ).pipe(Effect.mapError(incompletePurchaseEvidenceError));
  yield* checkOperationCorrelation(operation, requests);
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
  for (const operation of operations) {
    const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
      operation.retainedRequests ?? [],
    ).pipe(Effect.mapError(incompletePurchaseEvidenceError));
    yield* checkOperationCorrelation(operation, requests);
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
        const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
          original?.retainedRequests ?? [],
        ).pipe(Effect.mapError(incompletePurchaseEvidenceError));
        if (original) yield* checkOperationCorrelation(original, requests);
        const cancellations = requests.filter((request) => request.step === "cancelAtPeriodEnd");
        const request = cancellations[0];
        const parameters = request?.parameters;
        const metadata = parameters?.metadata;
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
          cancellations.length === 1 &&
          (request?.outcome === "verifiedResult" || request?.outcome === "unresolved") &&
          request.senderFinishedAt &&
          request.firstAttemptAt &&
          request.method === "POST" &&
          request.route === `/v1/subscriptions/${operation.subscriptionId}` &&
          request.targetResourceId === operation.subscriptionId &&
          (request.observedResourceId === undefined ||
            request.observedResourceId === operation.subscriptionId) &&
          request.apiVersion === stripeRequestOptions.apiVersion &&
          mappings.length === 1 &&
          mappings[0]?.publicationScope === `${request.accountId}:${request.livemode}` &&
          parameters &&
          Object.keys(parameters).length === 2 &&
          parameters.cancel_at_period_end === true &&
          Predicate.isObject(metadata) &&
          Object.keys(metadata).length === 4 &&
          metadata.synza_operation_id === original.id &&
          metadata.synza_plan_version_id === original.planVersionId &&
          metadata.synza_request_id === request.requestId &&
          metadata.synza_transition_step === "cancelAtPeriodEnd"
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
