import { Effect } from "effect";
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

import type { StripeCustomerTables } from "#customer/customer.storage.ts";
import { readPendingAction } from "#internal/pendingAction.ts";

import { checkOperationCorrelation, type OperationCorrelation } from "./acceptedRequestEvidence.ts";
import { buildPurchaseRequest, type PurchaseActionColumns } from "./purchaseAction.model.ts";
import type { AppliedColumns, PeriodColumns, PreparedSourceColumns } from "./subscriptionFacts.ts";

export type PurchaseOperation = AppliedColumns &
  PurchaseActionColumns &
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
    status: Stripe.Subscription.Status | null;
    updatedAt: Date;
    recordedAt: Date;
  };

type OperationInsert = Partial<
  AppliedColumns &
    PeriodColumns &
    PreparedSourceColumns &
    OperationCorrelation &
    PurchaseActionColumns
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

export const readPurchaseRequest = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<PurchaseTables, "synza_products"> &
    Partial<Pick<StripeCustomerTables, "synza_stripe_customer">>,
  operation: PurchaseOperation,
  stripeCustomerId?: string,
) {
  if (operation.pendingRequestId === null)
    return yield* buildPurchaseRequest(operation, undefined, stripeCustomerId);
  const versions = yield* tx.all(tables.synza_products.where({ id: operation.planVersionId }));
  if (versions.length !== 1) return yield* Effect.fail(incompletePurchaseEvidenceError());
  if (
    operation.pendingActionKind === "checkout" &&
    !stripeCustomerId &&
    tables.synza_stripe_customer
  ) {
    const associations = yield* tx.all(
      tables.synza_stripe_customer.where({
        customerId: operation.customerId,
      }),
    );
    if (associations.length !== 1) return yield* Effect.fail(incompletePurchaseEvidenceError());
    stripeCustomerId = associations[0]?.stripeCustomerId ?? undefined;
  }
  return yield* buildPurchaseRequest(operation, versions[0], stripeCustomerId);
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
    try: () => readPendingAction(operation),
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
      try: () => readPendingAction(operation),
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
            try: () => readPendingAction(original),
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
            original.pendingSenderFinishedAt !== null) ||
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
