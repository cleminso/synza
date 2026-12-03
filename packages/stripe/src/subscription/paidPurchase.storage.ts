import { DateTime, Effect } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import { assignmentStateAt, clearFutureAssignment } from "synza/subscription";

import { stripeDestination } from "#internal/stripeDestination.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { completeListEffect, resourceId } from "#internal/stripeResource.ts";

import {
  acceptAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
} from "./observation.storage.ts";
import {
  makePaidTransitionStore,
  paidTransitionError,
  type PaidTransitionClearance,
} from "./paidTransition.storage.ts";
import {
  checkOperationCorrelation,
  retireAcceptedAction,
  assertOperationScope,
} from "./purchase.storage.ts";
import {
  resolveCapturedSelection,
  readPurchaseSource,
  readPurchaseOperations,
} from "./purchase.storage.ts";
import type { PurchaseOperation } from "./purchase.storage.ts";
import type { PaidPurchaseExecutionTables } from "./purchaseExecution.model.ts";
import { readPreparedSource, stripeDate, type PreparedSource } from "./subscriptionFacts.ts";
import { readPaidPurchaseTransition } from "./upgradeNotificationBinding.ts";

export type PaidPurchaseTables = PaidPurchaseExecutionTables;

// @lat: [[purchases#Reentry and replay]]
// Admission fixes assignment and target. First preparation fixes the provider period.
export const readPaidPurchaseSource = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operationId: string,
) {
  const operations = yield* readPurchaseOperations(tx, tables, { id: operationId });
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
  );
  const now = yield* DateTime.nowAsDate;
  const kind = sourceVersion
    ? (yield* readPaidPurchaseTransition(operation, sourceVersion, target)).kind
    : undefined;
  if (
    !source ||
    !sourceVersion ||
    (assignmentStateAt(source, now) !== "current" &&
      !(kind === "crossCurrency" && source.phase === "ended")) ||
    !operation.sourceSubscriptionId
  ) {
    return yield* Effect.fail(paidTransitionError("The captured paid source is unavailable."));
  }
  if (!kind || (kind === "resume" && source.planVersionId !== target.id)) {
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "The original purchase requires operator reconciliation.",
      }),
    );
  }
  const { owner, applied } = yield* readPurchaseSource(tx, tables, operation);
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
  if (
    kind === "schedule" &&
    (operation.upgradeInvoiceId !== null ||
      operation.preparedSourceInvoiceId !== null ||
      operation.pendingKind === "upgrade" ||
      operation.pendingKind === "configureCardCollection")
  ) {
    return yield* Effect.fail(
      paidTransitionError("The captured schedule retains conflicting upgrade work."),
    );
  }
  if (prepared && kind === "upgrade" && !prepared.invoiceId)
    return yield* Effect.fail(
      paidTransitionError("The prepared upgrade source invoice is missing."),
    );
  if (
    assignmentStateAt(source, now) === "ended" &&
    source.endedAt?.getTime() !== (prepared?.boundary ?? 0) * 1000
  ) {
    return yield* Effect.fail(
      paidTransitionError("The captured source termination differs from its original boundary."),
    );
  }
  const associations = yield* tx.all(
    tables.synza_stripe_customer.where({ customerId: operation.customerId }),
  );
  const association = associations[0];
  const mappings = yield* tx.all(
    tables.synza_stripe_product.where({ planVersionId: sourceVersion.id }),
  );
  const sourceMapping = mappings[0];
  if (
    associations.length !== 1 ||
    !association?.stripeCustomerId ||
    mappings.length !== 1 ||
    !sourceMapping?.mappingVerifiedAt ||
    sourceMapping.stripePriceId !== applied.priceId ||
    !sourceMapping.publicationScope
  ) {
    return yield* Effect.fail(paidTransitionError("Source provider linkage is incomplete."));
  }
  if (
    operation.accountId !== null &&
    sourceMapping.publicationScope !== `${operation.accountId}:${operation.livemode}`
  )
    return yield* Effect.fail(paidTransitionError("The original operation scope differs."));
  const targetMappings =
    kind === "schedule" || kind === "upgrade"
      ? yield* tx.all(tables.synza_stripe_product.where({ planVersionId: target.id }))
      : [];
  const mapping = targetMappings[0];
  if (
    (kind === "schedule" || kind === "upgrade") &&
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

export const readPaidPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operationId: string,
) {
  const captured = yield* readPaidPurchaseSource(tx, tables, operationId);
  if (captured.kind === "resume") {
    if (!captured.resumeSource)
      return yield* Effect.fail(paidTransitionError("The resume source has not been prepared."));
    return { ...captured, kind: "resume" as const, fact: captured.resumeSource };
  }
  if (!captured.prepared)
    return yield* Effect.fail(paidTransitionError("The paid source has not been prepared."));
  return { ...captured, kind: captured.kind, fact: captured.prepared };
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
    billingTransaction(options.db, body).pipe(Effect.mapError(billingOperationError));
  const captured = yield* transaction((tx) =>
    Effect.gen(function* () {
      const source = yield* readPaidPurchaseSource(tx, options.tables, operationId);
      const observation = yield* readAssignmentObservation(tx, options.tables, {
        customerId: source.operation.customerId,
        assignmentId: source.source.id,
        planVersionId: source.source.planVersionId,
        subscriptionId: source.operation.sourceSubscriptionId!,
      });
      return { ...source, observation };
    }),
  );
  if (captured.kind === "resume") {
    return yield* transaction((tx) => readPaidPurchase(tx, options.tables, operationId));
  }
  if (captured.prepared) return { ...captured, kind: captured.kind, fact: captured.prepared };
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
  // Only upgrades need an invoice obligation. Resume and future changes need no payment gate.
  let prepared = fact;
  if (captured.kind === "upgrade") {
    yield* checkOperationCorrelation(captured.owner);
    const ownerInvoiceId = captured.owner.upgradeInvoiceId;
    if (
      ownerInvoiceId &&
      (captured.owner.accountId !== destination.accountId ||
        captured.owner.livemode !== destination.livemode)
    )
      return yield* Effect.fail(paidTransitionError("The source upgrade correlation is invalid."));
    const candidates = [
      ...new Set(
        [ownerInvoiceId, resourceId(subscription.latest_invoice)].filter((id): id is string =>
          Boolean(id),
        ),
      ),
    ];
    const matches: string[] = [];
    for (const id of candidates) {
      const invoice = yield* Effect.tryPromise({
        try: () => stripe.invoices.retrieve(id, {}, stripeRequestOptions),
        catch: () => paidTransitionError("Source invoice preparation is unavailable."),
      });
      if (
        invoice.id !== id ||
        resourceId(invoice.customer) !== captured.stripeCustomerId ||
        invoice.livemode !== destination.livemode ||
        resourceId(invoice.parent?.subscription_details?.subscription) !==
          captured.operation.sourceSubscriptionId
      )
        continue;
      const lines = yield* completeListEffect(() =>
        stripe.invoices.listLineItems(id, { limit: 100 }, stripeRequestOptions),
      ).pipe(Effect.mapError(() => paidTransitionError("Source invoice lines are unavailable.")));
      const matching = yield* Effect.try({
        try: () =>
          lines.filter(
            (line) =>
              line.invoice === id &&
              line.livemode === destination.livemode &&
              line.quantity === 1 &&
              line.parent?.type === "subscription_item_details" &&
              resourceId(line.parent.subscription_item_details?.subscription) ===
                captured.operation.sourceSubscriptionId &&
              resourceId(line.parent.subscription_item_details?.subscription_item) ===
                fact.itemId &&
              resourceId(line.pricing?.price_details?.price) === fact.priceId &&
              line.period.end === fact.boundary &&
              line.period.start >= fact.periodStartsAt &&
              line.period.start < fact.boundary &&
              (line.parent.subscription_item_details?.proration
                ? ownerInvoiceId === id
                : line.period.start === fact.periodStartsAt),
          ),
        catch: () => paidTransitionError("Source invoice attribution is invalid."),
      });
      if (matching.length > 1)
        return yield* Effect.fail(paidTransitionError("Source invoice attribution is ambiguous."));
      if (matching.length === 1) {
        matches.push(id);
        // The accepted original upgrade invoice is sufficient for this exact
        // period. A mutable latest-invoice pointer cannot replace or block it.
        if (id === ownerInvoiceId) break;
      }
    }
    if (matches.length !== 1)
      return yield* Effect.fail(paidTransitionError("The current source invoice is ambiguous."));
    prepared = { ...fact, invoiceId: matches[0]! };
  }
  return yield* transaction((tx) =>
    Effect.gen(function* () {
      const current = yield* readPaidPurchaseSource(tx, options.tables, operationId);
      if (current.prepared) return yield* readPaidPurchase(tx, options.tables, operationId);
      yield* checkAssignmentObservation(tx, options.tables, captured.observation);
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
      yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
        preparedSourceInvoiceId: prepared.invoiceId ?? null,
        preparedSourcePeriodStartsAt: stripeDate(prepared.periodStartsAt),
        preparedSourcePeriodEndsAt: stripeDate(prepared.boundary),
        preparedSourceBillingCycleAnchorAt: stripeDate(prepared.billingCycleAnchor),
      });
      return yield* readPaidPurchase(tx, options.tables, operationId);
    }),
  );
});

export const readFuturePurchases = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operation: PurchaseOperation,
) {
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: operation.customerId }),
  );
  const operations = yield* readPurchaseOperations(tx, tables, {
    customerId: operation.customerId,
  });
  const now = yield* DateTime.nowAsDate;
  return yield* Effect.try({
    try: () =>
      operations.filter(
        (row) =>
          row.id !== operation.id &&
          (row.outcome === "scheduled" || row.outcome === "accepted") &&
          row.sourceAssignmentId === operation.sourceAssignmentId &&
          assignments.some(
            (assignment) =>
              assignment.id === row.resultAssignmentId &&
              assignmentStateAt(assignment, now) === "future",
          ),
      ),
    catch: billingOperationError,
  });
});

export const clearLocalFuture = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operation: PurchaseOperation,
  clearance: PaidTransitionClearance,
) {
  const current = yield* readPaidPurchase(tx, tables, operation.id);
  const candidates = (yield* readFuturePurchases(tx, tables, operation)).filter((row) =>
    clearance.kind === "scheduleReleased"
      ? row.originalScheduleId === clearance.scheduleId
      : row.sourceSubscriptionId === clearance.subscriptionId && row.originalScheduleId === null,
  );
  const now = yield* DateTime.nowAsDate;
  for (const future of candidates) {
    if (!future.resultAssignmentId)
      return yield* Effect.fail(paidTransitionError("Future assignment linkage is missing."));
    // @lat: [[purchases#Reentry and replay]]
    // Retiring future access does not rewrite an accepted purchase's replay.
    yield* clearFutureAssignment(tx, tables, {
      customerRowId: operation.customerId,
      sourceAssignmentId: current.source.id,
      futureAssignmentId: future.resultAssignmentId,
      now,
    });
    yield* tx.update(tables.synza_stripe_subscription, future.stripeId, {
      ...retireAcceptedAction(future),
    });
  }
  yield* acceptAssignmentObservation(
    tx,
    tables,
    {
      customerId: operation.customerId,
      assignmentId: current.source.id,
      planVersionId: current.source.planVersionId,
      subscriptionId: operation.sourceSubscriptionId!,
    },
    clearance.kind === "scheduleReleased"
      ? { subscriptionScheduleId: null }
      : { cancelAtPeriodEnd: false },
  );
});

// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
export function makeObservedPaidTransitionStore(
  options: {
    readonly db: JazzDb;
    readonly tables: PaidPurchaseTables;
    readonly operationId: string;
    readonly accountId: string;
    readonly livemode: boolean;
  },
  initialObservation: Effect.Success<ReturnType<typeof readAssignmentObservation>>,
) {
  let observation = initialObservation;
  let clearedObservation: typeof observation | undefined;
  const store = makePaidTransitionStore({
    ...options,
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
  return {
    store,
    transitionStore: {
      ...store,
      confirm: Effect.fnUntraced(function* (...args: Parameters<typeof store.confirm>) {
        clearedObservation = undefined;
        yield* store.confirm(...args);
        // Advance only from this clearance's checked transaction after acceptance.
        // Never reprepare from a later read while retaining earlier provider evidence.
        if (clearedObservation) observation = clearedObservation;
      }),
    },
    checkObservation: (tx: JazzTransaction) =>
      checkAssignmentObservation(tx, options.tables, observation),
  };
}
