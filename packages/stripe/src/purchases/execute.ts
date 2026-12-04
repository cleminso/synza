import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import { selectPaidPurchaseTransition, type PurchaseIntegration } from "synza/subscription";

import type { PurchaseExecutionConfig } from "#purchases/execution.ts";
import { readPaidPurchaseSource } from "#purchases/sourceState.ts";
import type { PaidPurchaseTables } from "#purchases/sourceState.ts";
import {
  incompletePurchaseEvidenceError,
  makePurchaseStore,
  readPurchaseOperations,
} from "#purchases/state.ts";

import { continuePaidPurchase } from "./changeFuture.ts";
import { continueCheckoutPurchase } from "./startPaid.ts";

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
      const extensions = yield* tx.all(
        tables.synza_stripe_subscription.where({ purchaseId: purchase.id }),
      );
      if (extensions.length > 1) return yield* Effect.fail(incompletePurchaseEvidenceError());
      if (extensions.length === 0)
        yield* tx.insert(tables.synza_stripe_subscription, { purchaseId: purchase.id });
      if (purchase.hasBoundSource) {
        yield* readPaidPurchaseSource(tx, tables, purchase.id);
      }
    }, Effect.mapError(publicBillingError)),
    continuePurchase: Effect.fnUntraced(function* (operationId, invocation) {
      const operation = yield* billingTransaction(options.db, (tx) =>
        Effect.gen(function* () {
          const rows = yield* readPurchaseOperations(tx, tables, { id: operationId });
          if (rows.length !== 1 || !rows[0])
            return yield* Effect.fail(incompletePurchaseEvidenceError());
          return rows[0];
        }),
      ).pipe(Effect.mapError(publicBillingError));
      return yield* operation.sourceSubscriptionId !== null
        ? continuePaidPurchase({ ...options, apiKey: options.apiKey! }, operationId, invocation)
        : continueCheckoutPurchase(
            { ...options, apiKey: options.apiKey! },
            operationId,
            invocation,
          );
    }, Effect.mapError(publicBillingError)),
  };
}
