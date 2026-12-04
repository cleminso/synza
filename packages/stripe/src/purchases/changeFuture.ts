import { DateTime, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import { type SubscribeResult, type PurchaseIntegration } from "synza/subscription";

import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { stripeDestination } from "#provider/scope.ts";
import {
  continuePaidTransition,
  type PaidTransitionContext,
} from "#purchases/changeFutureProvider.ts";
import type { PurchaseExecutionConfig } from "#purchases/execution.ts";
import { paidTransitionError } from "#purchases/requests.ts";
import {
  makeObservedPaidTransitionStore,
  readFuturePurchases,
  readPaidPurchase,
  preparePaidPurchase,
  type PaidPurchaseTables,
} from "#purchases/sourceState.ts";
import { retireAcceptedAction } from "#purchases/state.ts";
import {
  acceptAssignmentObservation,
  readAssignmentObservation,
} from "#subscriptions/observations.ts";

import { continueCheckoutPurchase } from "./startPaid.ts";
import { completePurchase, purchaseCompletionStore } from "./state.ts";
import { continueUpgradePurchase } from "./upgrade.ts";

export const continuePaidPurchase = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  operationId: string,
  invocation: Parameters<PurchaseIntegration<SynzaError>["continuePurchase"]>[1],
): Effect.fn.Return<{ readonly changed: boolean; readonly result: SubscribeResult }, SynzaError> {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(publicBillingError));
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const captured = yield* preparePaidPurchase(options, stripe, operationId);
  if (captured.kind === "upgrade") return yield* continueUpgradePurchase(options, operationId);
  if (captured.kind === "crossCurrency") {
    return yield* continueCheckoutPurchase(options, operationId, invocation);
  }
  const observation = yield* transaction((tx) =>
    readAssignmentObservation(tx, options.tables, {
      customerId: captured.operation.customerId,
      assignmentId: captured.source.id,
      planVersionId: captured.source.planVersionId,
      subscriptionId: captured.operation.sourceSubscriptionId!,
    }),
  );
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
    boundary: captured.kind === "resume" ? undefined : captured.fact.boundary,
    targetPriceId: captured.targetPriceId,
    targetInterval: captured.target.billingInterval ?? undefined,
  };
  const { transitionStore, checkObservation } = makeObservedPaidTransitionStore(
    {
      ...options,
      operationId,
      accountId: destination.accountId,
      livemode: destination.livemode,
    },
    observation,
  );
  const facts = yield* continuePaidTransition(
    {
      ...options,
      stripe,
      store: transitionStore,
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
    (facts.kind !== "resume" && item.current_period_end !== context.boundary)
  ) {
    return yield* Effect.fail(
      paidTransitionError("Confirmed source terms differ from the captured purchase."),
    );
  }
  return yield* transaction((tx) =>
    Effect.gen(function* () {
      const current = yield* readPaidPurchase(tx, options.tables, operationId);
      yield* checkObservation(tx);
      if (
        (current.kind !== "resume" && current.fact.boundary !== context.boundary) ||
        current.fact.operationId !== captured.fact.operationId ||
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
      const identity = {
        customerRowId: current.operation.customerId,
        planVersionId: current.target.id,
        sourceAssignmentId: current.source.id,
        verifiedAt: now,
      };
      let completion;
      if (facts.kind === "resume") {
        completion = yield* completePurchase(tx, options.tables, operationId, {
          now,
          occupancy: purchaseCompletionStore(options.tables),
          evidence: { ...identity, kind: "sourceCurrent" },
        });
      } else if (facts.kind === "free" || facts.kind === "schedule") {
        const prior = yield* readFuturePurchases(tx, options.tables, current.operation);
        const replacedPurchases: { purchaseId: string; assignmentId: string }[] = [];
        for (const row of prior) {
          if (!row.resultAssignmentId)
            return yield* Effect.fail(paidTransitionError("Future assignment linkage is missing."));
          replacedPurchases.push({ purchaseId: row.id, assignmentId: row.resultAssignmentId });
        }
        completion = yield* completePurchase(tx, options.tables, operationId, {
          now,
          occupancy: purchaseCompletionStore(options.tables),
          evidence: {
            ...identity,
            kind: "futureTerms",
            scheduledFor: new Date(facts.boundary * 1000),
            replacedPurchases,
          },
        });
        for (const row of prior) {
          yield* tx.update(options.tables.synza_stripe_subscription, row.stripeId, {
            ...retireAcceptedAction(row),
          });
        }
      } else return yield* Effect.fail(paidTransitionError("Financial acceptance is unavailable."));
      const status = facts.kind === "resume" ? "accepted" : "scheduled";
      yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
        ...retireAcceptedAction({ ...current.operation, outcome: status }),
        subscriptionScheduleId: facts.kind === "schedule" ? facts.schedule.id : null,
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
                  periodEndAt: new Date(item!.current_period_end * 1000).toISOString(),
                },
              ],
            }
          : {}),
        subscriptionScheduleId: facts.kind === "schedule" ? facts.schedule.id : null,
      });
      return {
        changed: completion.changed,
        result: { status, paymentUrl: null, requiredAction: null } satisfies SubscribeResult,
      };
    }),
  );
});
