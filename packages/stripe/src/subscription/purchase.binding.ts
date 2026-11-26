import { Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import { SynzaError, billingTransaction, type CustomerRow } from "synza/effect";
import { resolveCapturedSelection as resolveCoreCapturedSelection } from "../../../synza/src/subscription/purchaseAdmission.service.ts";
import { selectPaidPurchaseTransition } from "../../../synza/src/subscription/purchase.policy.ts";
import type {
  PurchaseIntegration,
  PurchaseStore,
  PurchaseAssignmentFacts,
} from "../../../synza/src/subscription/purchaseIntegration.model.ts";
import {
  CapturedIntentSchema,
  RetainedRequestsReadSchema,
  type CapturedIntent,
} from "../jazz/stripe.payloads.ts";
import type { PurchaseOperation, PurchaseTables } from "./purchase.storage.ts";
import { stripeOperationError } from "../internal/stripeError.ts";
import { continueCheckoutPurchase } from "../checkout/purchase.service.ts";
import {
  continuePaidPurchase,
  readPaidPurchase,
  type PaidPurchaseTables,
} from "./paidPurchase.service.ts";
import type { SubscribeOptions } from "./subscribe.command.ts";

const incomplete = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Purchase evidence is incomplete.",
  });
const unavailable = () =>
  new SynzaError({
    code: "SERVICE_UNAVAILABLE",
    message: "This subscription change requires provider execution.",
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

const purchaseOperationFacts = Effect.fnUntraced(function* (operation: PurchaseOperation) {
  const capturedIntent = yield* Schema.decodeUnknownEffect(CapturedIntentSchema)(
    operation.capturedIntent,
  ).pipe(Effect.mapError(incomplete));
  return { ...operationIdentityFacts(operation), capturedIntent };
});

const openOperationFacts = Effect.fnUntraced(function* (operation: PurchaseOperation) {
  const requests =
    operation.retainedRequests === null
      ? []
      : yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
          operation.retainedRequests,
        ).pipe(Effect.mapError(incomplete));
  return {
    ...operationIdentityFacts(operation),
    hasUnresolvedRequests: requests.some((step) => step.outcome === "unresolved"),
  };
});

const readSourceOperation = Effect.fnUntraced(function* (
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
    return yield* Effect.fail(incomplete());
  return operations.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0];
});

function makePurchaseStore(tables: PurchaseTables): PurchaseStore<SynzaError> {
  return {
    find: (tx, customerId, requestKey) =>
      tx.all(tables.synza_stripe_subscription.where({ customerId, requestKey })).pipe(
        Effect.flatMap((rows) => Effect.forEach(rows, purchaseOperationFacts)),
        Effect.mapError(stripeOperationError),
      ),
    list: (tx, customerId, excludedOperationId) =>
      tx.all(tables.synza_stripe_subscription.where({ customerId })).pipe(
        Effect.flatMap((rows) =>
          Effect.forEach(
            rows.filter((row) => row.id !== excludedOperationId),
            openOperationFacts,
          ),
        ),
        Effect.mapError(stripeOperationError),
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
        Effect.mapError(stripeOperationError),
      ),
  };
}

// @lat: [[storage#Purchase admission]]
// Admission methods join the caller's acceptance transaction. Continuation
// reads the admitted identity separately, then executes outside database retries.
export function makePurchaseIntegration(
  options: Pick<SubscribeOptions, "tables" | "db" | "apiKey" | "stripeConfig">,
): PurchaseIntegration<SynzaError> {
  const { tables } = options;
  return {
    ...makePurchaseStore(tables),
    insert: Effect.fnUntraced(function* (tx, selection, decision) {
      const sourceOperation = selection.source
        ? yield* readSourceOperation(tx, tables, selection.customer.id, selection.source)
        : undefined;
      const row = yield* tx.insert(tables.synza_stripe_subscription, {
        customerId: selection.customer.id,
        requestKey: selection.requestKey,
        planVersionId: selection.target.id,
        requestedTransition: selection.samePlan && !selection.noOp ? "resume" : "selectPlan",
        capturedIntent: selection.capturedIntent,
        sourceAssignmentId: selection.source?.id ?? null,
        sourceSubscriptionId: sourceOperation?.subscriptionId ?? null,
        resultAssignmentId: decision.resultAssignmentId,
        ...(decision.outcome === "accepted" ? { outcomeRecordedAt: decision.now } : {}),
        outcome: decision.outcome,
        recordedAt: decision.now,
        updatedAt: decision.now,
      });
      return yield* purchaseOperationFacts(row);
    }, Effect.mapError(stripeOperationError)),
    recordOutcome: (tx, operationId, resultAssignmentId, now) =>
      tx
        .update(tables.synza_stripe_subscription, operationId, {
          outcome: "accepted",
          resultAssignmentId,
          outcomeRecordedAt: now,
          updatedAt: now,
        })
        .pipe(Effect.asVoid, Effect.mapError(stripeOperationError)),
    assertExecutable: Effect.fnUntraced(function* (tx, purchase) {
      if (!options.apiKey) return yield* Effect.fail(unavailable());
      if ("kind" in purchase) {
        if (purchase.sourceVersion?.amountMinor != null) {
          const kind = selectPaidPurchaseTransition(
            purchase.sourceVersion,
            purchase.target,
            purchase.samePlan,
          );
          if (!kind || kind === "crossCurrency") return yield* Effect.fail(unavailable());
        } else if (purchase.samePlan || purchase.target.amountMinor === null) {
          return yield* Effect.fail(unavailable());
        }
        return;
      }
      if (purchase.hasBoundSource) {
        const paid = yield* readPaidPurchase(tx, tables, purchase.id);
        if (paid.kind === "crossCurrency") return yield* Effect.fail(unavailable());
      }
    }, Effect.mapError(stripeOperationError)),
    continuePurchase: Effect.fnUntraced(function* (operationId) {
      const operation = yield* billingTransaction(options.db, (tx) =>
        Effect.gen(function* () {
          const rows = yield* tx.all(tables.synza_stripe_subscription.where({ id: operationId }));
          if (rows.length !== 1 || !rows[0]) return yield* Effect.fail(incomplete());
          return rows[0];
        }),
      ).pipe(Effect.mapError(stripeOperationError));
      return yield* operation.sourceSubscriptionId !== null
        ? continuePaidPurchase({ ...options, apiKey: options.apiKey! }, operationId)
        : continueCheckoutPurchase({ ...options, apiKey: options.apiKey! }, operationId);
    }, Effect.mapError(stripeOperationError)),
  };
}

export const resolveCapturedSelection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  customer: CustomerRow,
  operation: PurchaseOperation,
  capturedIntent: CapturedIntent,
) {
  return yield* resolveCoreCapturedSelection(
    tx,
    tables,
    customer,
    yield* purchaseOperationFacts(operation),
    capturedIntent,
    makePurchaseStore(tables),
  );
});
