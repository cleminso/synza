import { Effect } from "effect";
import { SynzaError, billingTransaction } from "synza/effect";
import { selectPaidPurchaseTransition } from "../../../synza/src/subscription/purchase.policy.ts";
import type { PurchaseIntegration } from "../../../synza/src/subscription/purchaseIntegration.model.ts";
import {
  incompletePurchaseEvidenceError,
  makePurchaseStore,
  purchaseOperationFacts,
  readSourceOperation,
} from "./purchase.storage.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";
import { continueCheckoutPurchase } from "../checkout/purchase.service.ts";
import { continuePaidPurchase } from "./paidPurchase.service.ts";
import { readPaidPurchase } from "./paidPurchase.storage.ts";
import type { JazzDb } from "jazz-tools/effect";
import type { PaidPurchaseTables } from "./paidPurchase.storage.ts";
import type { PurchaseExecutionConfig } from "./purchaseExecution.model.ts";

const unavailable = () =>
  new SynzaError({
    code: "SERVICE_UNAVAILABLE",
    message: "This subscription change requires provider execution.",
  });

// @lat: [[storage#Purchase admission]]
// Admission methods join the caller's acceptance transaction. Continuation
// reads the admitted identity separately, then executes outside database retries.
export function makePurchaseIntegration(
  options: {
    readonly db: JazzDb;
    readonly tables: PaidPurchaseTables;
    readonly apiKey?: string | undefined;
    readonly stripeConfig?: PurchaseExecutionConfig["stripeConfig"] | undefined;
  },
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
    }, Effect.mapError(billingOperationError)),
    recordOutcome: (tx, operationId, resultAssignmentId, now) =>
      tx
        .update(tables.synza_stripe_subscription, operationId, {
          outcome: "accepted",
          resultAssignmentId,
          outcomeRecordedAt: now,
          updatedAt: now,
        })
        .pipe(Effect.asVoid, Effect.mapError(billingOperationError)),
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
    }, Effect.mapError(billingOperationError)),
    continuePurchase: Effect.fnUntraced(function* (operationId) {
      const operation = yield* billingTransaction(options.db, (tx) =>
        Effect.gen(function* () {
          const rows = yield* tx.all(tables.synza_stripe_subscription.where({ id: operationId }));
          if (rows.length !== 1 || !rows[0])
            return yield* Effect.fail(incompletePurchaseEvidenceError());
          return rows[0];
        }),
      ).pipe(Effect.mapError(billingOperationError));
      return yield* operation.sourceSubscriptionId !== null
        ? continuePaidPurchase({ ...options, apiKey: options.apiKey! }, operationId)
        : continueCheckoutPurchase({ ...options, apiKey: options.apiKey! }, operationId);
    }, Effect.mapError(billingOperationError)),
  };
}
