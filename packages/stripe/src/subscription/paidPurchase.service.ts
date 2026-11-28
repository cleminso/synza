import { DateTime, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import {
  assignmentStateAt,
  billingTransaction,
  clearFutureAssignment,
  scheduleAssignment,
  SynzaError,
  type SubscribeResult,
} from "synza/effect";
import { makeStripeClient } from "../internal/stripeClient.ts";
import { stripeRequestOptions } from "../internal/stripeRequest.ts";
import { stripeDestination } from "../internal/stripeDestination.ts";
import { continuePaidTransition, type PaidTransitionContext } from "./paidTransition.provider.ts";
import { makePaidTransitionStore, paidTransitionError } from "./paidTransition.storage.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";
import type { PurchaseExecutionConfig } from "./purchaseExecution.model.ts";
import { continueUpgradePurchase } from "./upgradePurchase.service.ts";
import { continueCheckoutPurchase } from "../checkout/purchase.service.ts";
import {
  clearLocalFuture,
  readFuturePurchases,
  readPaidPurchase,
  type PaidPurchaseTables,
} from "./paidPurchase.storage.ts";
import {
  acceptAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
} from "./observation.storage.ts";

export const continuePaidPurchase = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  operationId: string,
): Effect.fn.Return<{ readonly changed: boolean; readonly result: SubscribeResult }, SynzaError> {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(billingOperationError));
  const captured = yield* transaction((tx) => readPaidPurchase(tx, options.tables, operationId));
  if (captured.kind === "upgrade") return yield* continueUpgradePurchase(options, operationId);
  if (captured.kind === "crossCurrency") {
    return yield* continueCheckoutPurchase(options, operationId);
  }
  let observation = yield* transaction((tx) =>
    readAssignmentObservation(tx, options.tables, {
      customerId: captured.operation.customerId,
      assignmentId: captured.source.id,
      planVersionId: captured.source.planVersionId,
      subscriptionId: captured.operation.sourceSubscriptionId!,
    }),
  );
  let clearedObservation: typeof observation | undefined;
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(() => paidTransitionError("Stripe destination is unavailable.")),
  );
  if (destination.scope !== captured.scope)
    return yield* Effect.fail(paidTransitionError("The source belongs to another Stripe scope."));
  const context: PaidTransitionContext = {
    kind: captured.kind,
    operationId,
    planVersionId: captured.target.id,
    accountId: destination.accountId,
    livemode: destination.livemode,
    stripeCustomerId: captured.stripeCustomerId,
    sourceSubscriptionId: captured.operation.sourceSubscriptionId!,
    sourceItemId: captured.fact.itemId,
    sourcePriceId: captured.fact.priceId,
    boundary: captured.fact.boundary,
    targetPriceId: captured.targetPriceId,
    targetInterval: captured.target.billingInterval ?? undefined,
  };
  const store = makePaidTransitionStore({
    ...options,
    operationId,
    accountId: destination.accountId,
    livemode: destination.livemode,
    acceptClearance: (tx, operation, clearance) =>
      Effect.gen(function* () {
        yield* checkAssignmentObservation(tx, options.tables, observation);
        yield* clearLocalFuture(tx, options.tables, operation, clearance);
        clearedObservation = yield* readAssignmentObservation(
          tx,
          options.tables,
          observation.identity,
        );
      }).pipe(Effect.mapError(billingOperationError)),
  });
  const facts = yield* continuePaidTransition(
    {
      ...options,
      stripe,
      store: {
        ...store,
        confirm: Effect.fnUntraced(function* (...args: Parameters<typeof store.confirm>) {
          clearedObservation = undefined;
          yield* store.confirm(...args);
          // Advance only from this clearance's checked transaction after acceptance.
          // Never reprepare from a later read while retaining earlier provider evidence.
          if (clearedObservation) observation = clearedObservation;
        }),
      },
    },
    context,
  );
  const item = facts.subscription.items.data[0];
  if (
    facts.subscription.items.has_more ||
    facts.subscription.items.data.length !== 1 ||
    item?.id !== context.sourceItemId ||
    item.price.id !== context.sourcePriceId ||
    item.quantity !== 1 ||
    item.current_period_end !== context.boundary
  ) {
    return yield* Effect.fail(
      paidTransitionError("Confirmed source terms differ from the captured purchase."),
    );
  }
  return yield* transaction((tx) =>
    Effect.gen(function* () {
      const current = yield* readPaidPurchase(tx, options.tables, operationId);
      yield* checkAssignmentObservation(tx, options.tables, observation);
      if (
        current.fact.boundary !== context.boundary ||
        current.fact.itemId !== context.sourceItemId ||
        current.fact.priceId !== context.sourcePriceId ||
        current.operation.sourceSubscriptionId !== context.sourceSubscriptionId ||
        current.stripeCustomerId !== context.stripeCustomerId ||
        current.scope !== destination.scope ||
        current.target.id !== context.planVersionId ||
        current.kind !== context.kind ||
        current.targetPriceId !== context.targetPriceId
      ) {
        return yield* Effect.fail(paidTransitionError("The captured source evidence changed."));
      }
      const now = yield* DateTime.nowAsDate;
      let resultAssignmentId = current.source.id;
      let status: "accepted" | "scheduled";
      if (facts.kind === "resume") {
        const assignments = yield* tx.all(
          options.tables.synza_subscriptions.where({ customerId: current.operation.customerId }),
        );
        if (
          assignments.some(
            (row) =>
              row.sourceAssignmentId === current.source.id &&
              assignmentStateAt(row, now) === "future",
          )
        ) {
          return yield* Effect.fail(
            paidTransitionError("Local future intent has not been cleared."),
          );
        }
        status = "accepted";
      } else if (facts.kind === "free" || facts.kind === "schedule") {
        // Schedule replacement is local only after Stripe confirms the new intent.
        const prior = yield* readFuturePurchases(tx, options.tables, current.operation);
        for (const row of prior) {
          if (!row.resultAssignmentId)
            return yield* Effect.fail(paidTransitionError("Future assignment linkage is missing."));
          // @lat: [[purchases#Reentry and replay]]
          // The target can retire while its accepted purchase stays historical.
          yield* clearFutureAssignment(tx, options.tables, {
            customerRowId: current.operation.customerId,
            sourceAssignmentId: current.source.id,
            futureAssignmentId: row.resultAssignmentId,
            now,
          });
        }
        resultAssignmentId = yield* scheduleAssignment(tx, options.tables, {
          customerRowId: current.operation.customerId,
          planVersionId: current.target.id,
          sourceAssignmentId: current.source.id,
          scheduledFor: new Date(context.boundary * 1000),
          now,
        });
        status = "scheduled";
      } else return yield* Effect.fail(paidTransitionError("Financial acceptance is unavailable."));
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
        outcome: status,
        resultAssignmentId,
        outcomeRecordedAt: now,
        updatedAt: now,
        subscriptionScheduleId: facts.kind === "schedule" ? facts.schedule.id : null,
        ...(facts.kind === "resume"
          ? {
              subscriptionId: context.sourceSubscriptionId,
            }
          : {}),
      });
      yield* acceptAssignmentObservation(tx, options.tables, observation.identity, {
        cancelAtPeriodEnd: facts.kind === "free",
        appliedTerms: { subscriptionItemId: context.sourceItemId, priceId: context.sourcePriceId },
        ...(facts.kind === "resume"
          ? {
              itemPeriods: [
                {
                  subscriptionItemId: context.sourceItemId,
                  periodStartAt: new Date(item!.current_period_start * 1000).toISOString(),
                  periodEndAt: new Date(context.boundary * 1000).toISOString(),
                },
              ],
            }
          : {}),
        subscriptionScheduleId: facts.kind === "schedule" ? facts.schedule.id : null,
        updatedAt: now,
      });
      return { changed: true, result: { status, paymentUrl: null, requiredAction: null } };
    }),
  );
});
