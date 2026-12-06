import { DateTime, Effect } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import { assignmentStateAt, completePurchase, resolveCapturedSelection } from "synza/subscription";

import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { resourceId } from "#provider/resources.ts";
import { stripeDestination } from "#provider/scope.ts";
import type { PaidTransitionClearance } from "#subscriptions/changeFuture.ts";
import type { PaidPurchaseExecutionTables as PaidPurchaseTables } from "#subscriptions/execute.ts";
import {
  writeAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
} from "#subscriptions/observations.ts";
import {
  readPurchaseState,
  readPurchaseOwnership,
  type PurchaseOwnership,
} from "#subscriptions/purchase.ts";
import { paidTransitionError } from "#subscriptions/purchase.ts";
import { readPreparedSource, stripeDate, type PreparedSource } from "#subscriptions/purchase.ts";
import { makePurchaseFacts } from "#subscriptions/purchase.ts";
import { retireAcceptedAction, assertOperationScope } from "#subscriptions/purchase.ts";
import { readPurchaseSource } from "#subscriptions/purchase.ts";
import { readPaidPurchaseTransition, isCapturedSchedule } from "#subscriptions/purchase.ts";

// @lat: [[purchases#Reentry and replay]]
// Admission fixes assignment and target. First preparation fixes the provider period.
export const readPaidPurchaseSource = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operationId: string,
) {
  const facts = yield* readPurchaseState(tx, tables, { id: operationId });
  const { operations } = facts;
  const operation = operations[0];
  if (operations.length !== 1 || !operation || operation.outcome !== "unresolved") {
    return yield* Effect.fail(paidTransitionError("The original paid purchase is not open."));
  }
  const customers = yield* tx.all(tables.synza_customers.where({ id: operation.customerId }));
  const customer = customers[0];
  if (customers.length !== 1 || !customer || customer.removalId !== null) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer lifecycle state changed." }),
    );
  }
  const { source, target, sourceVersion } = yield* resolveCapturedSelection(
    tx,
    tables,
    customer,
    operation,
    makePurchaseFacts(tables),
  );
  const now = yield* DateTime.nowAsDate;
  const kind = sourceVersion
    ? (yield* readPaidPurchaseTransition(operation, sourceVersion, target)).kind
    : undefined;
  if (
    !source ||
    !sourceVersion ||
    (assignmentStateAt(source, now) !== "current" &&
      !(kind === "crossCurrency" && source.endedAt !== null)) ||
    !operation.sourceSubscriptionId
  ) {
    return yield* Effect.fail(paidTransitionError("The captured paid source is unavailable."));
  }
  if (!kind || kind === "upgrade" || (kind === "resume" && source.planVersionId !== target.id)) {
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "The original purchase requires operator reconciliation.",
      }),
    );
  }
  const {
    owner,
    applied,
    mapping: sourceMapping,
  } = yield* readPurchaseSource(tx, tables, operation, facts);
  const prepared = yield* Effect.try({
    try: () => {
      const period = kind === "resume" ? undefined : readPreparedSource(operation);
      return period
        ? {
            ...period,
            operationId: owner.id,
            itemId: applied.subscriptionItemId,
            priceId: applied.priceId,
          }
        : undefined;
    },
    catch: () => paidTransitionError("The prepared source is invalid."),
  });
  const resumeSource =
    kind === "resume"
      ? {
          operationId: owner.id,
          itemId: applied.subscriptionItemId,
          priceId: applied.priceId,
          invoiceId: undefined,
          periodStartsAt: undefined,
          boundary: undefined,
          billingCycleAnchor: undefined,
        }
      : undefined;
  if (kind === "schedule" && !isCapturedSchedule(operation, sourceVersion, target)) {
    return yield* Effect.fail(
      paidTransitionError("The captured schedule retains conflicting upgrade work."),
    );
  }
  if (
    assignmentStateAt(source, now) === "ended" &&
    source.endedAt?.getTime() !== (prepared?.boundary ?? 0) * 1000
  ) {
    return yield* Effect.fail(
      paidTransitionError("The captured source termination differs from its original boundary."),
    );
  }
  const association = facts.association;
  if (!association?.stripeCustomerId) {
    return yield* Effect.fail(paidTransitionError("Source provider linkage is incomplete."));
  }
  if (
    operation.accountId !== null &&
    sourceMapping.publicationScope !== `${operation.accountId}:${operation.livemode}`
  )
    return yield* Effect.fail(paidTransitionError("The original operation scope differs."));
  const targetMappings =
    kind === "schedule"
      ? yield* tx.all(tables.synza_stripe_product.where({ planVersionId: target.id }))
      : [];
  const mapping = targetMappings[0];
  if (
    kind === "schedule" &&
    (targetMappings.length !== 1 ||
      !mapping?.mappingVerifiedAt ||
      !mapping.stripePriceId ||
      mapping.publicationScope !== sourceMapping.publicationScope ||
      (target.billingInterval !== "month" && target.billingInterval !== "year"))
  ) {
    return yield* Effect.fail(paidTransitionError("The captured target mapping is incomplete."));
  }
  return {
    operation,
    source,
    target,
    sourceVersion,
    kind,
    owner,
    applied,
    prepared,
    resumeSource,
    stripeCustomerId: association.stripeCustomerId,
    scope: sourceMapping.publicationScope,
    targetPriceId: mapping?.stripePriceId ?? undefined,
  };
});

function preparedPaidSource(captured: Effect.Success<ReturnType<typeof readPaidPurchaseSource>>) {
  if (captured.kind === "resume") {
    if (!captured.resumeSource)
      throw paidTransitionError("The resume source has not been prepared.");
    return { ...captured, kind: "resume" as const, fact: captured.resumeSource };
  }
  if (!captured.prepared) throw paidTransitionError("The paid source has not been prepared.");
  return { ...captured, kind: captured.kind, fact: captured.prepared };
}

export const readPaidPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operationId: string,
) {
  const captured = yield* readPaidPurchaseSource(tx, tables, operationId);
  return yield* Effect.try({ try: () => preparedPaidSource(captured), catch: publicBillingError });
});

// @lat: [[purchases#Reentry and replay]]
// No provider writes run here. Competing preparers return the one accepted binding.
// Later reads never recapture the period, including after renewal or cleanup.
export const preparePaidPurchase = Effect.fnUntraced(function* (
  options: { readonly db: JazzDb; readonly tables: PaidPurchaseTables },
  stripe: Stripe,
  operationId: string,
) {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(publicBillingError));
  const captured = yield* transaction((tx) =>
    Effect.gen(function* () {
      const source = yield* readPaidPurchaseSource(tx, options.tables, operationId);
      const observation =
        source.kind === "resume" || source.prepared
          ? undefined
          : yield* readAssignmentObservation(tx, options.tables, {
              customerId: source.operation.customerId,
              assignmentId: source.source.id,
              planVersionId: source.source.planVersionId,
              subscriptionId: source.operation.sourceSubscriptionId!,
            });
      return { ...source, observation };
    }),
  );
  if (captured.kind === "resume") {
    return yield* Effect.try({
      try: () => preparedPaidSource(captured),
      catch: publicBillingError,
    });
  }
  if (captured.prepared)
    return {
      ...captured,
      kind: captured.kind,
      fact: captured.prepared,
    };
  if (captured.operation.pendingKind !== null)
    return yield* Effect.fail(paidTransitionError("Provider work has no prepared source."));
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(() => paidTransitionError("Stripe destination is unavailable.")),
  );
  if (destination.scope !== captured.scope)
    return yield* Effect.fail(paidTransitionError("The source belongs to another Stripe scope."));
  const subscription = yield* Effect.tryPromise({
    try: () =>
      stripe.subscriptions.retrieve(
        captured.operation.sourceSubscriptionId!,
        {},
        stripeRequestOptions,
      ),
    catch: () => paidTransitionError("Source preparation is unavailable."),
  });
  const fact = yield* Effect.try({
    try: (): PreparedSource => {
      const item = subscription.items.data[0];
      if (
        subscription.id !== captured.operation.sourceSubscriptionId ||
        resourceId(subscription.customer) !== captured.stripeCustomerId ||
        subscription.livemode !== destination.livemode ||
        subscription.status === "canceled" ||
        subscription.collection_method !== "charge_automatically" ||
        subscription.pending_update !== null ||
        subscription.trial_end !== null ||
        subscription.pause_collection !== null ||
        subscription.items.has_more ||
        subscription.items.data.length !== 1 ||
        !item ||
        item.id !== captured.applied.subscriptionItemId ||
        item.price.id !== captured.applied.priceId ||
        item.quantity !== 1
      )
        throw paidTransitionError("The current source does not match the captured assignment.");
      const base: PreparedSource = {
        operationId: captured.owner.id,
        itemId: item.id,
        priceId: item.price.id,
        periodStartsAt: item.current_period_start,
        boundary: item.current_period_end,
        billingCycleAnchor: subscription.billing_cycle_anchor,
      };
      stripeDate(base.periodStartsAt);
      stripeDate(base.boundary);
      stripeDate(base.billingCycleAnchor);
      if (base.periodStartsAt >= base.boundary || base.billingCycleAnchor > base.periodStartsAt)
        throw paidTransitionError("The source billing period is invalid.");
      return base;
    },
    catch: () => paidTransitionError("The source billing period is invalid."),
  });
  return yield* transaction((tx) =>
    Effect.gen(function* () {
      const current = yield* readPaidPurchaseSource(tx, options.tables, operationId);
      if (current.prepared)
        return yield* Effect.try({
          try: () => preparedPaidSource(current),
          catch: publicBillingError,
        });
      yield* checkAssignmentObservation(tx, options.tables, captured.observation!);
      if (
        current.operation.pendingKind !== null ||
        current.target.id !== captured.target.id ||
        current.targetPriceId !== captured.targetPriceId ||
        current.kind !== captured.kind ||
        current.owner.id !== captured.owner.id ||
        current.operation.sourceSubscriptionId !== captured.operation.sourceSubscriptionId ||
        current.stripeCustomerId !== captured.stripeCustomerId ||
        current.scope !== captured.scope ||
        current.applied.subscriptionItemId !== fact.itemId ||
        current.applied.priceId !== fact.priceId
      )
        return yield* Effect.fail(
          paidTransitionError("Source ownership changed during preparation."),
        );
      yield* Effect.try({
        try: () => assertOperationScope(current.operation, destination),
        catch: () => paidTransitionError("The original operation scope differs."),
      });
      const fields = {
        preparedSourceInvoiceId: null,
        preparedSourcePeriodStartsAt: stripeDate(fact.periodStartsAt),
        preparedSourcePeriodEndsAt: stripeDate(fact.boundary),
        preparedSourceBillingCycleAnchorAt: stripeDate(fact.billingCycleAnchor),
      };
      yield* tx.update(
        options.tables.synza_stripe_subscription,
        current.operation.stripeId,
        fields,
      );
      // Only these extension fields changed in this attempt. Reuse its checked
      // selection instead of reconstructing the same commercial state.
      return yield* Effect.try({
        try: () =>
          preparedPaidSource({
            ...current,
            operation: { ...current.operation, ...fields },
            prepared: fact,
          }),
        catch: publicBillingError,
      });
    }),
  );
});

export const readFuturePurchases = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operation: PurchaseOwnership,
) {
  const operations = yield* readPurchaseOwnership(tx, tables, {
    customerId: operation.customerId,
  });
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: operation.customerId }),
  );
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  return operations.filter(
    (row) =>
      row.id !== operation.id &&
      row.id === source?.acceptedFuturePurchaseId &&
      row.outcome === "scheduled" &&
      row.sourceAssignmentId === operation.sourceAssignmentId,
  );
});

export const clearLocalFuture = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operation: PurchaseOwnership,
  clearance: PaidTransitionClearance,
  candidates: readonly PurchaseOwnership[],
  observation: Effect.Success<ReturnType<typeof readAssignmentObservation>>,
) {
  const now = yield* DateTime.nowAsDate;
  const clearedPurchases = candidates.map((future) => ({ purchaseId: future.id }));
  const completion = yield* completePurchase(tx, tables, operation.id, {
    now,
    providerFacts: makePurchaseFacts(tables),
    evidence: {
      kind: "futureCleared",
      customerRowId: operation.customerId,
      planVersionId: operation.planVersionId,
      sourceAssignmentId: observation.identity.assignmentId,
      verifiedAt: now,
      clearedPurchases,
    },
  });
  for (const future of candidates) {
    yield* tx.update(tables.synza_stripe_subscription, future.stripeId, {
      ...retireAcceptedAction(future),
    });
  }
  yield* writeAssignmentObservation(
    tx,
    tables,
    observation,
    clearance.kind === "scheduleReleased"
      ? { subscriptionScheduleId: null }
      : { cancelAtPeriodEnd: false },
  );
  return (
    completion.changed ||
    (clearance.kind === "cancellationCleared" && observation.fact.cancelAtPeriodEnd === true)
  );
});
