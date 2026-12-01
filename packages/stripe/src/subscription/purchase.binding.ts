import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import { selectPaidPurchaseTransition, type PurchaseIntegration } from "synza/subscription";

import { continueCheckoutPurchase } from "#checkout/purchase.service.ts";

import { continuePaidPurchase } from "./paidPurchase.service.ts";
import { readPaidPurchaseSource } from "./paidPurchase.storage.ts";
import type { PaidPurchaseTables } from "./paidPurchase.storage.ts";
import {
  incompletePurchaseEvidenceError,
  makePurchaseStore,
  purchaseOperationFacts,
  readSourceOperation,
} from "./purchase.storage.ts";
import type { PurchaseExecutionConfig } from "./purchaseExecution.model.ts";

const unavailable = () =>
  new SynzaError({
    code: "SERVICE_UNAVAILABLE",
    message: "This subscription change requires provider execution.",
  });

// @lat: [[storage#Purchase admission]]
// Admission methods join the caller's acceptance transaction. Continuation
// reads the admitted identity separately, then executes outside database retries.
export function makePurchaseIntegration(options: {
  readonly db: JazzDb;
  readonly tables: PaidPurchaseTables;
  readonly apiKey?: string | undefined;
  readonly stripeConfig?: PurchaseExecutionConfig["stripeConfig"] | undefined;
}): PurchaseIntegration<SynzaError> {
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
        requestedPlanId: selection.requestedPlanId,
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
          if (!kind) return yield* Effect.fail(unavailable());
        } else if (purchase.samePlan || purchase.target.amountMinor === null) {
          return yield* Effect.fail(unavailable());
        }
        return;
      }
      if (purchase.hasBoundSource) {
        yield* readPaidPurchaseSource(tx, tables, purchase.id);
      }
    }, Effect.mapError(billingOperationError)),
    continuePurchase: Effect.fnUntraced(function* (operationId, invocation) {
      const operation = yield* billingTransaction(options.db, (tx) =>
        Effect.gen(function* () {
          const rows = yield* tx.all(tables.synza_stripe_subscription.where({ id: operationId }));
          if (rows.length !== 1 || !rows[0])
            return yield* Effect.fail(incompletePurchaseEvidenceError());
          return rows[0];
        }),
      ).pipe(Effect.mapError(billingOperationError));
      return yield* operation.sourceSubscriptionId !== null
        ? continuePaidPurchase({ ...options, apiKey: options.apiKey! }, operationId, invocation)
        : continueCheckoutPurchase(
            { ...options, apiKey: options.apiKey! },
            operationId,
            invocation,
          );
    }, Effect.mapError(billingOperationError)),
  };
}
