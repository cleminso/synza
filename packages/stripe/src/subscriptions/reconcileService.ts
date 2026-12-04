import { DateTime, Effect, Equal, Predicate } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  assignmentStateAt,
  assignmentCoverageChangeAt,
  selectPaidPurchaseTransition,
  type SubscriptionTables,
  type SubscribeResult,
  notifySubscriptionChange,
  type SubscriptionCallbacks,
} from "synza/subscription";
import { hasLiveScheduledAssignment } from "synza/subscription";

import type { PriceTerms } from "#catalog/terms.ts";
import { prepareInvoiceObservation, retryInvoiceObservation } from "#invoices/observations.ts";
import { readInvoiceRevision, writeInvoiceProjection } from "#invoices/projection.ts";
import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { completeListEffect, resourceId } from "#provider/resources.ts";
import { stripeDestination } from "#provider/scope.ts";
import {
  readCurrentSubscriptionItem,
  verifyAppliedSubscriptionTerms,
  verifyPrice,
} from "#purchases/appliedTerms.ts";
import { completeScheduledPurchase } from "#purchases/completeScheduled.ts";
import type { PurchaseExecutionConfig } from "#purchases/execution.ts";
import { operationMetadataKey, versionMetadataKey } from "#purchases/paidStartState.ts";
import { readCheckoutOwnership } from "#purchases/paidStartState.ts";
import { verifySubscriptionEvidence } from "#purchases/settlement.ts";
import { readAppliedItem, readPreparedSource } from "#purchases/sourceFacts.ts";
import type { PaidPurchaseTables } from "#purchases/sourceState.ts";
import { prepareDirectPurchase } from "#purchases/startDirectPaid.ts";
import { occupiedPlanVersions } from "#purchases/state.ts";
import { completeAssignmentLifecycle, purchaseCompletionStore } from "#purchases/state.ts";
import {
  checkOperationCorrelation,
  samePendingInputs,
  readPurchaseOperations,
} from "#purchases/state.ts";
import {
  incompletePurchaseEvidenceError,
  readPurchaseActionIdentity,
  readPurchaseSource,
} from "#purchases/state.ts";
import {
  acceptAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
} from "#subscriptions/observations.ts";
import { webhookCompletionError, type WebhookProcessingFailure } from "#webhooks/inbox.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  webhookStorageError,
  type WebhookTables,
} from "#webhooks/inbox.ts";
import { sameWebhookProcessingInput } from "#webhooks/input.ts";

import { makeSubscriptionRead, type SubscriptionReadTables } from "./read.ts";

type ReconciliationInput =
  | { readonly kind: "scheduled"; readonly operationId: string }
  | {
      readonly kind: "coverage";
      /** Original invoice operation, not the newest operation on the remote Subscription. */
      readonly operationId: string;
      readonly invoiceId: string;
    }
  | { readonly kind: "lifecycle"; readonly operationId: string };

type ReconciliationResult = {
  readonly changed: boolean;
  readonly result: SubscribeResult;
};

type ReconciliationIdentity = {
  readonly subscriptionId: string;
  readonly stripeCustomerId: string;
  readonly planVersionId: string;
  readonly accountId: string;
  readonly livemode: boolean;
  readonly type?: string | undefined;
  readonly metadataRequestId?: string | null | undefined;
  readonly requestKey?: string | null | undefined;
};

const unknownEvidence = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish supported subscription reconciliation evidence.",
  });
const conflict = () =>
  new SynzaError({
    code: "CONFLICT",
    message: "The original subscription reconciliation is no longer eligible.",
  });
const acceptedResult = {
  status: "accepted",
  paymentUrl: null,
  requiredAction: null,
} satisfies SubscribeResult;

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw unknownEvidence();
}

function readStripe<A>(read: () => Promise<A>) {
  return Effect.tryPromise({ try: read, catch: unknownEvidence });
}

const readOperation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operationId: string,
) {
  const rows = yield* readPurchaseOperations(tx, tables, { id: operationId });
  if (rows.length !== 1 || !rows[0]) return yield* Effect.fail(unknownEvidence());
  yield* checkOperationCorrelation(rows[0]).pipe(Effect.mapError(unknownEvidence));
  return rows[0];
});

// @lat: [[subscriptions#Conflicting and future changes]]
// Pending updates can leave target metadata on a Subscription that still bills
// the source. A cross-currency cancellation also carries replacement metadata.
// Follow exact retained request and assignment ownership, never the newest operation.
const resolveSourceObservationOwner = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  requested: ReconciliationInput,
  expected?: ReconciliationIdentity,
) {
  if (requested.kind === "scheduled") return undefined;
  const observed = yield* readOperation(tx, tables, requested.operationId);
  // A resume receipt retains metadata identity, not the creating owner's terms.
  // Keep that identity for provider proof and revalidate both owners at acceptance.
  if (observed.outcome === "accepted" && observed.requestedTransition === "resume") {
    const request = yield* readPurchaseActionIdentity(observed).pipe(
      Effect.mapError(unknownEvidence),
    );
    const { owner } = yield* readPurchaseSource(tx, tables, observed);
    const [sourceVersion] = yield* tx.all(
      tables.synza_products.where({ id: observed.planVersionId }),
    );
    if (
      observed.sourceAssignmentId !== observed.resultAssignmentId ||
      owner.planVersionId !== observed.planVersionId ||
      !sourceVersion ||
      sourceVersion.amountMinor === null ||
      (requested.kind === "lifecycle" && request && !request.senderRevision) ||
      (expected &&
        (expected.subscriptionId !== observed.sourceSubscriptionId ||
          expected.planVersionId !== observed.planVersionId ||
          expected.accountId !== observed.accountId ||
          expected.livemode !== observed.livemode))
    )
      return yield* Effect.fail(unknownEvidence());
    return {
      observed,
      request,
      owner,
      sourceVersion,
      boundary: undefined,
      crossCurrency: false as const,
    };
  }
  const observesReplacementSource =
    requested.kind === "lifecycle" &&
    expected?.subscriptionId === observed.sourceSubscriptionId &&
    observed.subscriptionId !== null &&
    observed.subscriptionId !== observed.sourceSubscriptionId;
  if (
    (observed.outcome === "accepted" && !observesReplacementSource) ||
    (requested.kind === "lifecycle" && observed.outcome === "scheduled")
  )
    return undefined;
  if (
    requested.kind === "lifecycle" &&
    (observed.requestedTransition !== "selectPlan" ||
      !observed.sourceAssignmentId ||
      !observed.sourceSubscriptionId)
  )
    return undefined;
  if (
    (observed.outcome !== "unresolved" &&
      observed.outcome !== "closedWithoutActivation" &&
      !(observed.outcome === "accepted" && observesReplacementSource)) ||
    observed.requestedTransition !== "selectPlan" ||
    !observed.sourceAssignmentId ||
    !observed.sourceSubscriptionId
  )
    return yield* Effect.fail(unknownEvidence());
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: observed.customerId }),
  );
  const source = assignments.find((row) => row.id === observed.sourceAssignmentId);
  const versions = yield* tx.all(tables.synza_products);
  const sourceVersion = versions.find((row) => row.id === source?.planVersionId);
  const target = versions.find((row) => row.id === observed.planVersionId);
  const crossCurrency =
    requested.kind === "lifecycle" &&
    sourceVersion?.currency !== target?.currency &&
    sourceVersion?.planId !== target?.planId;
  if (
    !source ||
    !sourceVersion ||
    !target ||
    sourceVersion.amountMinor === null ||
    target.amountMinor === null ||
    (!crossCurrency && target.amountMinor <= sourceVersion.amountMinor) ||
    !sourceVersion.groupId ||
    sourceVersion.groupId !== target.groupId ||
    (!crossCurrency && sourceVersion.currency !== target.currency) ||
    (expected &&
      (expected.subscriptionId !== observed.sourceSubscriptionId ||
        expected.planVersionId !== target.id))
  )
    return yield* Effect.fail(unknownEvidence());
  const request = yield* readPurchaseActionIdentity(observed).pipe(
    Effect.mapError(unknownEvidence),
  );
  yield* checkOperationCorrelation(observed, request).pipe(Effect.mapError(unknownEvidence));
  const upgrade = request?.step === "upgrade" ? request : undefined;
  const { owner } = yield* readPurchaseSource(tx, tables, observed);
  const context = yield* Effect.try({
    try: () => readPreparedSource(observed, true),
    catch: incompletePurchaseEvidenceError,
  });
  const mutation =
    request &&
    (crossCurrency
      ? ["cancelAtPeriodEnd"]
      : ["upgrade", "clearCancellation", "configureCardCollection"]
    ).includes(request.step ?? "");
  const completed =
    observed.outcome === "accepted" || observed.outcome === "closedWithoutActivation";
  if (completed) {
    if (
      (crossCurrency ? !observed.sourceCancellationConfirmed : !observed.upgradeInvoiceId) ||
      !observed.accountId ||
      (expected &&
        (observed.accountId !== expected.accountId || observed.livemode !== expected.livemode))
    )
      return yield* Effect.fail(unknownEvidence());
  } else if (request && !mutation && !(crossCurrency && observed.sourceCancellationConfirmed))
    return yield* Effect.fail(unknownEvidence());
  // @lat: [[stripeExecution#Completion and recovery]]
  // Source lifecycle reads use current cancellation state, not causal execution
  // evidence. Retained senders must stop even when their result is verified.
  if (crossCurrency && request && !request.senderRevision)
    return yield* Effect.fail(unknownEvidence());
  if (!completed && mutation && request) {
    const step = request.step;
    // A verified label on unresolved business work does not replace original
    // execution evidence or authorize a current-state-only observation.
    if (
      step === "cancelAtPeriodEnd" &&
      request.observedResourceId !== undefined &&
      request.observedResourceId !== observed.sourceSubscriptionId
    )
      return yield* Effect.fail(unknownEvidence());
    if (
      !request.firstAttemptAt ||
      request.targetResourceId !== observed.sourceSubscriptionId ||
      (expected &&
        (request.accountId !== expected.accountId || request.livemode !== expected.livemode))
    )
      return yield* Effect.fail(unknownEvidence());
  }
  if (
    upgrade &&
    !completed &&
    (!context.invoiceId ||
      observed.pendingKind !== "upgrade" ||
      Math.floor(upgrade.firstAttemptAt.getTime() / 1000) < context.periodStartsAt ||
      Math.floor(upgrade.firstAttemptAt.getTime() / 1000) >= context.boundary)
  )
    return yield* Effect.fail(unknownEvidence());
  return { observed, request, owner, sourceVersion, boundary: context.boundary, crossCurrency };
});

// @lat: [[stripe#Operation identity and correlation]]
// Phase-independent bindings also protect accepted replay. Current eligibility
// belongs to activation; replay must not restore a retired or replaced target.
const readScheduledCorrelation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operation: Effect.Success<ReturnType<typeof readOperation>>,
  expected: ReconciliationIdentity,
  targetKind: "free" | "paid",
) {
  yield* checkOperationCorrelation(operation).pipe(Effect.mapError(unknownEvidence));
  if (
    operation.accountId !== expected.accountId ||
    operation.livemode !== expected.livemode ||
    (targetKind === "free"
      ? !operation.sourceCancellationConfirmed
      : !operation.originalScheduleId || !operation.scheduleUpdated)
  )
    return yield* Effect.fail(unknownEvidence());
  const subscriptions: SubscriptionTables["synza_subscriptions"] = tables.synza_subscriptions;
  const assignments = yield* tx.all(subscriptions.where({ customerId: operation.customerId }));
  const assignment = assignments.find((row) => row.id === operation.resultAssignmentId);
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  const targets = yield* tx.all(
    tables.synza_products.where({ id: operation.planVersionId }).orderBy("version", "desc"),
  );
  const target = targets[0];
  const customers = yield* tx.all(tables.synza_customers.where({ id: operation.customerId }));
  const associations = yield* tx.all(
    tables.synza_stripe_customer.where({ customerId: operation.customerId }),
  );
  const mappings = source
    ? yield* tx.all(tables.synza_stripe_product.where({ planVersionId: source.planVersionId }))
    : [];
  if (
    operation.requestedTransition !== "selectPlan" ||
    (operation.outcome !== "scheduled" && operation.outcome !== "accepted") ||
    !target ||
    (targetKind === "free" ? target.amountMinor !== null : target.amountMinor === null) ||
    target.id !== expected.planVersionId ||
    target.planId !== operation.requestedPlanId ||
    !source ||
    !assignment ||
    assignment.planVersionId !== target.id ||
    assignment.sourceAssignmentId !== source.id ||
    !assignment.scheduledFor ||
    !Number.isFinite(assignment.scheduledFor.getTime()) ||
    operation.sourceSubscriptionId !== expected.subscriptionId ||
    customers.length !== 1 ||
    associations.length !== 1 ||
    associations[0]?.stripeCustomerId !== expected.stripeCustomerId ||
    mappings.length !== 1 ||
    mappings[0]?.publicationScope !== `${expected.accountId}:${expected.livemode}`
  )
    return yield* Effect.fail(unknownEvidence());
  return {
    customerId: operation.customerId,
    sourceAssignmentId: source.id,
    sourcePlanVersionId: source.planVersionId,
    resultAssignmentId: assignment.id,
    scheduledFor: assignment.scheduledFor.getTime(),
  };
});

const readReconciliation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  input: ReconciliationInput,
  operation: Effect.Success<ReturnType<typeof readOperation>>,
) {
  if (operation.outcome !== (input.kind === "scheduled" ? "scheduled" : "accepted"))
    return yield* Effect.fail(conflict());
  const customers = yield* tx.all(tables.synza_customers.where({ id: operation.customerId }));
  const customer = customers[0];
  const subscriptions: SubscriptionTables["synza_subscriptions"] = tables.synza_subscriptions;
  const assignments = yield* tx.all(subscriptions.where({ customerId: operation.customerId }));
  const assignment = assignments.find((row) => row.id === operation.resultAssignmentId);
  const source =
    input.kind === "scheduled"
      ? assignments.find((row) => row.id === operation.sourceAssignmentId)
      : assignment;
  const versions = yield* tx.all(tables.synza_products);
  const target = versions.find((row) => row.id === operation.planVersionId);
  const sourceVersion = versions.find((row) => row.id === source?.planVersionId);
  if (
    input.kind === "scheduled" &&
    sourceVersion &&
    target?.amountMinor != null &&
    (selectPaidPurchaseTransition(sourceVersion, target, false, operation.replacementTiming) !==
      "schedule" ||
      operation.upgradeInvoiceId !== null ||
      operation.preparedSourceInvoiceId !== null)
  )
    return yield* Effect.fail(unknownEvidence());
  if (
    customers.length !== 1 ||
    !customer ||
    customer.removalId !== null ||
    !assignment ||
    assignment.planVersionId !== operation.planVersionId ||
    !target ||
    !source ||
    !sourceVersion ||
    sourceVersion.amountMinor === null ||
    source.effectiveAt === null ||
    (input.kind === "scheduled" &&
      (assignment.effectiveAt !== null ||
        assignment.endedAt !== null ||
        assignment.sourceAssignmentId !== source.id ||
        !assignment.scheduledFor ||
        !(
          source.endedAt === null ||
          (target.amountMinor === null &&
            source.endedAt !== null &&
            source.endedAt?.getTime() === assignment.scheduledFor.getTime())
        ))) ||
    (input.kind !== "scheduled" && assignment.effectiveAt === null)
  )
    return yield* Effect.fail(conflict());
  if (operation.requestedPlanId !== target.planId) return yield* Effect.fail(unknownEvidence());
  const associations = yield* tx.all(
    tables.synza_stripe_customer.where({ customerId: customer.id }),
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
    !sourceMapping.publicationScope ||
    !sourceMapping.stripePriceId ||
    !sourceMapping.stripeProductId ||
    !sourceVersion.currency ||
    !sourceVersion.billingInterval ||
    !sourceVersion.taxTreatment
  )
    return yield* Effect.fail(unknownEvidence());
  const subscriptionId =
    input.kind === "scheduled" ? operation.sourceSubscriptionId : operation.subscriptionId;
  if (!subscriptionId) return yield* Effect.fail(unknownEvidence());
  const operations = yield* readPurchaseOperations(tx, tables, { customerId: customer.id });
  if (input.kind === "scheduled" && source.endedAt !== null) {
    // @lat: [[subscriptions#Scheduled activation]]
    // Reordered verified termination does not cancel this explicit Free intent.
    // Only the original boundary can cross this seam; a successor still wins.
    const now = yield* DateTime.nowAsDate;
    yield* Effect.try({
      try: () =>
        requireEvidence(
          operation.requestedTransition === "selectPlan" &&
            target.amountMinor === null &&
            target.groupId !== null &&
            target.groupId === sourceVersion.groupId &&
            target.planId !== sourceVersion.planId &&
            assignmentStateAt(source, now) === "ended" &&
            assignmentStateAt(assignment, now) === "future" &&
            assignment.effectiveAt === null &&
            assignment.endedAt === null &&
            source.effectiveAt !== null &&
            source.endedAt !== null &&
            source.endedAt <= now &&
            source.effectiveAt <= source.endedAt &&
            assignments.every((row) => {
              if (row.id === source.id || row.id === assignment.id) return true;
              const version = versions.find((value) => value.id === row.planVersionId);
              return (
                assignmentStateAt(row, now) === "ended" ||
                (version !== undefined &&
                  version.groupId !== target.groupId &&
                  version.planId !== target.planId)
              );
            }),
        ),
      catch: conflict,
    });
    for (const candidate of operations) {
      if (candidate.id === operation.id) continue;
      const version = versions.find((row) => row.id === candidate.planVersionId);
      if (
        version &&
        version.groupId !== target.groupId &&
        version.planId !== target.planId &&
        candidate.sourceAssignmentId !== source.id &&
        candidate.resultAssignmentId !== assignment.id
      )
        continue;
      if (
        candidate.outcome === "unresolved" ||
        (yield* Effect.try({
          try: () => hasLiveScheduledAssignment(candidate, assignments, now),
          catch: unknownEvidence,
        })) ||
        candidate.pendingKind !== null
      )
        return yield* Effect.fail(conflict());
    }
  }
  const linked =
    input.kind === "scheduled"
      ? operations.filter(
          (row) =>
            row.outcome === "accepted" &&
            row.resultAssignmentId === source.id &&
            row.planVersionId === source.planVersionId &&
            row.subscriptionId === subscriptionId &&
            row.appliedSubscriptionItemId !== null,
        )
      : [operation];
  const applied = [];
  for (const row of linked) {
    if (
      row.accountId === null ||
      row.livemode === null ||
      sourceMapping.publicationScope !== `${row.accountId}:${row.livemode}`
    )
      return yield* Effect.fail(unknownEvidence());
    applied.push(
      yield* Effect.try({
        try: () => readAppliedItem(row, true),
        catch: unknownEvidence,
      }),
    );
  }
  const sourceItem = applied[0];
  if (
    !sourceItem ||
    applied.some((value) => value.subscriptionItemId !== sourceItem.subscriptionItemId)
  )
    return yield* Effect.fail(unknownEvidence());
  const sourceTerms = { ...sourceItem, priceId: sourceMapping.stripePriceId };
  const request = yield* readPurchaseActionIdentity(operation).pipe(
    Effect.mapError(unknownEvidence),
  );
  yield* checkOperationCorrelation(operation, request).pipe(Effect.mapError(unknownEvidence));
  const targetMappings =
    input.kind === "scheduled" && target.amountMinor !== null
      ? yield* tx.all(tables.synza_stripe_product.where({ planVersionId: target.id }))
      : [];
  const targetMapping = targetMappings[0];
  if (
    input.kind === "scheduled" &&
    target.amountMinor !== null &&
    (targetMappings.length !== 1 ||
      !targetMapping?.mappingVerifiedAt ||
      targetMapping.publicationScope !== sourceMapping.publicationScope ||
      !targetMapping.stripePriceId ||
      !targetMapping.stripeProductId ||
      !target.currency ||
      !target.billingInterval ||
      !target.taxTreatment)
  )
    return yield* Effect.fail(unknownEvidence());
  const sourcePriceTerms: PriceTerms = {
    productId: sourceMapping.stripeProductId,
    amountMinor: sourceVersion.amountMinor,
    currency: sourceVersion.currency,
    interval: sourceVersion.billingInterval,
    taxTreatment: sourceVersion.taxTreatment,
  };
  return {
    operation,
    assignment,
    source,
    target,
    operations,
    request,
    sourceTerms,
    sourcePriceTerms,
    targetMapping,
    subscriptionId,
    stripeCustomerId: association.stripeCustomerId,
    scope: sourceMapping.publicationScope,
  };
});

// @lat: [[reconcileSubscription#Main sequence]]
// Bind local ownership before any provider observation. The deferred preparation
// returns a database-only decision for combined notification acceptance.
export const bindSubscriptionReconciliation = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  requested: ReconciliationInput,
  expected?: ReconciliationIdentity,
): Effect.fn.Return<
  Effect.Effect<
    (tx: JazzTransaction) => Effect.Effect<ReconciliationResult, SynzaError | JazzError>,
    SynzaError
  >,
  SynzaError
> {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(publicBillingError));
  const original = yield* transaction((tx) =>
    readOperation(tx, options.tables, requested.operationId),
  );
  if (
    original.outcome === "closedWithoutActivation" &&
    original.terminalReason === "EXPIRED_UNPAID_SUBSCRIPTION"
  ) {
    if (!expected) return yield* Effect.fail(unknownEvidence());
    return Effect.succeed(
      Effect.fnUntraced(function* (tx: JazzTransaction) {
        const state = yield* readCheckoutOwnership(tx, options.tables, requested.operationId);
        if (
          state.operation.outcome !== original.outcome ||
          state.operation.terminalReason !== original.terminalReason ||
          state.operation.subscriptionId !== expected.subscriptionId ||
          state.operation.planVersionId !== expected.planVersionId ||
          state.stripeCustomerId !== expected.stripeCustomerId ||
          state.operation.accountId !== expected.accountId ||
          state.operation.livemode !== expected.livemode
        )
          return yield* Effect.fail(conflict());
        return { changed: false, result: acceptedResult };
      }),
    );
  }
  if (
    original.outcome === "unresolved" &&
    original.pendingKind === "createSubscription" &&
    requested.kind !== "scheduled"
  )
    return Effect.gen(function* () {
      const state = yield* transaction((tx) =>
        readCheckoutOwnership(tx, options.tables, requested.operationId),
      );
      if (state.customer.removalId === null) {
        const direct = yield* prepareDirectPurchase(
          options,
          requested.operationId,
          expected,
          requested.kind === "coverage" ? requested.invoiceId : undefined,
        );
        if (requested.kind === "coverage") {
          const current = yield* transaction((tx) =>
            readOperation(tx, options.tables, requested.operationId),
          );
          // @lat: [[stripe#Payment coverage evidence]]
          // Concurrent activation can return replay without invoice proof.
          // Rebind retained invoice work to ordinary coverage verification.
          if (current.outcome === "accepted") {
            const prepare = yield* bindSubscriptionReconciliation(options, requested, expected);
            return yield* prepare;
          }
        }
        return direct;
      }
      return yield* Effect.fail(conflict());
    });
  // Replay precedes provider access and current assignment eligibility. An old
  // accepted key remains accepted after replacement; retired targets never revive.
  const initial = yield* transaction((tx) =>
    Effect.gen(function* () {
      const coverageOwner = yield* resolveSourceObservationOwner(
        tx,
        options.tables,
        requested,
        expected,
      );
      const selected = coverageOwner
        ? { ...requested, operationId: coverageOwner.owner.id }
        : requested;
      const operation = yield* readOperation(tx, options.tables, selected.operationId);
      // @lat: [[stripeNotifications#Notifications and reconciliation]]
      // The original operation selects verification, not the newest operation on
      // its source Subscription. Accepted Free targets retain scheduled replay.
      const targets =
        requested.kind === "lifecycle"
          ? yield* tx.all(
              options.tables.synza_products
                .where({ id: operation.planVersionId })
                .orderBy("version", "desc"),
            )
          : [];
      const target = targets[0];
      const scheduledFree = requested.kind === "lifecycle" && target?.amountMinor === null;
      if (scheduledFree && !expected) return yield* Effect.fail(unknownEvidence());
      const scheduledPaid =
        requested.kind === "lifecycle" && !scheduledFree && operation.outcome === "scheduled";
      const input: ReconciliationInput =
        scheduledFree || scheduledPaid
          ? { kind: "scheduled", operationId: operation.id }
          : selected;
      const captured =
        input.kind === "scheduled" && operation.outcome === "accepted"
          ? undefined
          : yield* readReconciliation(tx, options.tables, input, operation);
      if (scheduledPaid && captured?.target.amountMinor === null)
        return yield* Effect.fail(conflict());
      const correlation =
        (scheduledFree || scheduledPaid) && expected
          ? yield* readScheduledCorrelation(
              tx,
              options.tables,
              operation,
              expected,
              scheduledFree ? "free" : "paid",
            )
          : undefined;
      const observesScheduledSource =
        input.kind === "scheduled" && captured?.target.amountMinor === null;
      const observation =
        captured && input.kind !== "coverage"
          ? yield* readAssignmentObservation(tx, options.tables, {
              customerId: captured.operation.customerId,
              assignmentId: observesScheduledSource ? captured.source.id : captured.assignment.id,
              planVersionId: observesScheduledSource
                ? captured.source.planVersionId
                : captured.target.id,
              subscriptionId: captured.subscriptionId,
            })
          : undefined;
      return { input, scheduledFree, correlation, captured, coverageOwner, observation };
    }),
  );
  const { input, scheduledFree } = initial;
  const revalidateCorrelation = Effect.fnUntraced(function* (tx: JazzTransaction) {
    if (!initial.correlation || !expected) return;
    const operation = yield* readOperation(tx, options.tables, input.operationId);
    const current = yield* readScheduledCorrelation(
      tx,
      options.tables,
      operation,
      expected,
      scheduledFree ? "free" : "paid",
    );
    if (
      current.customerId !== initial.correlation.customerId ||
      current.sourceAssignmentId !== initial.correlation.sourceAssignmentId ||
      current.sourcePlanVersionId !== initial.correlation.sourcePlanVersionId ||
      current.resultAssignmentId !== initial.correlation.resultAssignmentId ||
      current.scheduledFor !== initial.correlation.scheduledFor
    )
      return yield* Effect.fail(conflict());
  });
  const captured = initial.captured;
  if (!captured)
    return Effect.succeed((tx: JazzTransaction) =>
      Effect.gen(function* () {
        yield* revalidateCorrelation(tx);
        const operation = yield* readOperation(tx, options.tables, input.operationId);
        if (operation.outcome !== "accepted") return yield* Effect.fail(conflict());
        return { changed: false, result: acceptedResult };
      }),
    );
  // @lat: [[stripe#Operation identity and correlation]]
  // A notification supplies its original identities, not the newest operation
  // sharing a remote Subscription. Conflicts authorize no provider work.
  if (
    expected &&
    (captured.subscriptionId !== expected.subscriptionId ||
      captured.stripeCustomerId !== expected.stripeCustomerId ||
      captured.target.id !== (initial.coverageOwner?.sourceVersion.id ?? expected.planVersionId) ||
      captured.scope !== `${expected.accountId}:${expected.livemode}`)
  )
    return yield* Effect.fail(unknownEvidence());
  return Effect.gen(function* () {
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
      Effect.mapError(unknownEvidence),
    );
    if (destination.scope !== captured.scope) return yield* Effect.fail(unknownEvidence());
    if (
      initial.coverageOwner &&
      (initial.coverageOwner.observed.accountId !== destination.accountId ||
        initial.coverageOwner.observed.livemode !== destination.livemode)
    )
      return yield* Effect.fail(unknownEvidence());
    const verifiedAt = yield* DateTime.nowAsDate;
    const revalidateSourceOwner = Effect.fnUntraced(function* (tx: JazzTransaction) {
      const original = initial.coverageOwner;
      if (!original) return;
      const owner = yield* resolveSourceObservationOwner(tx, options.tables, requested, expected);
      if (
        !owner ||
        owner.owner.id !== original.owner.id ||
        owner.observed.outcome !== original.observed.outcome ||
        owner.observed.customerId !== original.observed.customerId ||
        owner.observed.sourceAssignmentId !== original.observed.sourceAssignmentId ||
        owner.observed.sourceSubscriptionId !== original.observed.sourceSubscriptionId ||
        owner.observed.planVersionId !== original.observed.planVersionId ||
        owner.observed.sourceCancellationConfirmed !==
          original.observed.sourceCancellationConfirmed ||
        owner.observed.upgradeInvoiceId !== original.observed.upgradeInvoiceId ||
        owner.boundary !== original.boundary ||
        !Equal.equals(owner.request, original.request) ||
        !samePendingInputs(owner.observed, original.observed) ||
        owner.observed.preparedSourceInvoiceId !== original.observed.preparedSourceInvoiceId ||
        owner.observed.preparedSourcePeriodStartsAt?.getTime() !==
          original.observed.preparedSourcePeriodStartsAt?.getTime() ||
        owner.observed.preparedSourceBillingCycleAnchorAt?.getTime() !==
          original.observed.preparedSourceBillingCycleAnchorAt?.getTime()
      )
        return yield* Effect.fail(conflict());
    });

    if (input.kind === "coverage") {
      const expectedInvoiceRevision = yield* transaction((tx) =>
        readInvoiceRevision(tx, options.tables, input.invoiceId, destination),
      );
      const evidence = yield* verifySubscriptionEvidence({
        stripe,
        operationId: input.operationId,
        planVersionId: captured.target.id,
        stripeCustomerId: captured.stripeCustomerId,
        productId: captured.sourcePriceTerms.productId,
        priceId: captured.sourceTerms.priceId,
        terms: captured.sourcePriceTerms,
        now: verifiedAt,
        intent: {
          kind: "coverage",
          subscriptionId: captured.subscriptionId,
          invoiceId: input.invoiceId,
          subscriptionItemId: captured.sourceTerms.subscriptionItemId,
          ...(initial.coverageOwner
            ? {
                invoiceCorrelation: {
                  operationId: initial.coverageOwner.observed.id,
                  planVersionId: initial.coverageOwner.observed.planVersionId,
                },
              }
            : {}),
          livemode: destination.livemode,
        },
      });
      if (!evidence) return yield* Effect.fail(unknownEvidence());
      // @lat: [[subscriptions#Accepted access]]
      // Historical settlement updates financial facts only. Every access
      // extension requires current applied source terms, even for touching proof.
      const periodStartsAt = new Date(evidence.periodStartsAt);
      const periodEndsAt = new Date(evidence.periodEndsAt);
      const coverage = {
        startsAt: periodStartsAt,
        endsAt: periodEndsAt,
        verifiedAt: new Date(evidence.verifiedAt),
      };
      const decisionAt = yield* DateTime.nowAsDate;
      const coverageChange = yield* Effect.try({
        try: () => assignmentCoverageChangeAt(captured.assignment, coverage, decisionAt),
        catch: unknownEvidence,
      });
      const establishesCurrentTerms = coverageChange !== "unchanged";
      if (establishesCurrentTerms) {
        const subscription = yield* readStripe(() =>
          stripe.subscriptions.retrieve(captured.subscriptionId, {}, stripeRequestOptions),
        );
        if (
          subscription.id !== captured.subscriptionId ||
          resourceId(subscription.customer) !== captured.stripeCustomerId ||
          subscription.livemode !== destination.livemode ||
          subscription.currency !== captured.sourcePriceTerms.currency ||
          subscription.collection_method !== "charge_automatically" ||
          subscription.status !== "active" ||
          subscription.pending_update === undefined ||
          subscription.trial_start !== null ||
          subscription.trial_end !== null ||
          subscription.pause_collection !== null
        )
          return yield* Effect.fail(unknownEvidence());
        const item = yield* readCurrentSubscriptionItem(
          stripe,
          subscription,
          captured.sourceTerms.priceId,
          captured.sourcePriceTerms,
        );
        if (
          item.id !== captured.sourceTerms.subscriptionItemId ||
          new Date(item.current_period_start * 1000).toISOString() !== evidence.periodStartsAt ||
          new Date(item.current_period_end * 1000).toISOString() !== evidence.periodEndsAt
        )
          return yield* Effect.fail(unknownEvidence());
      }
      // @lat: [[stripe#Payment coverage evidence]]
      // Renewal may carry upgrade metadata. Its verified period must not start
      // before the independently retained source boundary.
      if (
        initial.coverageOwner?.boundary !== undefined &&
        Date.parse(evidence.periodStartsAt) < initial.coverageOwner.boundary * 1000
      )
        return yield* Effect.fail(unknownEvidence());
      return (tx: JazzTransaction) =>
        Effect.gen(function* () {
          yield* revalidateSourceOwner(tx);
          const operation = yield* readOperation(tx, options.tables, input.operationId);
          const current = yield* readReconciliation(tx, options.tables, input, operation);
          yield* unchanged(captured, current);
          const now = yield* DateTime.nowAsDate;
          const completion = yield* completeAssignmentLifecycle(
            tx,
            options.tables,
            current.assignment.id,
            {
              now,
              occupancy: purchaseCompletionStore(options.tables),
              evidence: {
                kind: establishesCurrentTerms ? "service" : "settlement",
                customerRowId: current.operation.customerId,
                planVersionId: current.assignment.planVersionId,
                purchaseId: input.operationId,
                verifiedAt: new Date(evidence.verifiedAt),
                coverage,
              },
            },
          );
          yield* writeInvoiceProjection(tx, options.tables, {
            customerRowId: current.operation.customerId,
            invoice: evidence.invoice,
            expectedRevision: expectedInvoiceRevision,
            scope: destination,
          });
          // Historical settlement must not overwrite current cancellation or item
          // observations: it deliberately contains no proof of current applied terms.
          return { changed: completion.changed, result: acceptedResult };
        });
    }

    const subscription = yield* readStripe(() =>
      stripe.subscriptions.retrieve(captured.subscriptionId, {}, stripeRequestOptions),
    );
    yield* Effect.try({
      try: () =>
        requireEvidence(
          subscription.id === captured.subscriptionId &&
            resourceId(subscription.customer) === captured.stripeCustomerId &&
            subscription.livemode === destination.livemode &&
            subscription.collection_method === "charge_automatically" &&
            subscription.pending_update === null &&
            subscription.trial_start === null &&
            subscription.trial_end === null &&
            subscription.pause_collection === null &&
            Predicate.isObjectOrArray(subscription.metadata) &&
            typeof subscription.cancel_at_period_end === "boolean",
        ),
      catch: unknownEvidence,
    });
    const items = yield* completeListEffect(() =>
      stripe.subscriptionItems.list(
        { subscription: captured.subscriptionId, limit: 100 },
        stripeRequestOptions,
      ),
    ).pipe(Effect.mapError(unknownEvidence));
    yield* Effect.try({
      try: () =>
        requireEvidence(
          items.length === 1 &&
            items[0]?.id === captured.sourceTerms.subscriptionItemId &&
            items[0].subscription === captured.subscriptionId &&
            items[0].quantity === 1 &&
            items[0].price !== null &&
            typeof items[0].price === "object" &&
            typeof items[0].price.id === "string" &&
            Number.isSafeInteger(items[0].current_period_start) &&
            Number.isSafeInteger(items[0].current_period_end) &&
            items[0].current_period_start >= 0 &&
            items[0].current_period_start < items[0].current_period_end &&
            Number.isFinite(new Date(items[0].current_period_start * 1000).getTime()) &&
            Number.isFinite(new Date(items[0].current_period_end * 1000).getTime()),
        ),
      catch: unknownEvidence,
    });
    const item = items[0]!;

    if (input.kind === "scheduled" && captured.target.amountMinor !== null) {
      const mapping = captured.targetMapping!;
      const { currency, billingInterval, taxTreatment } = captured.target;
      if (
        !currency ||
        !billingInterval ||
        !taxTreatment ||
        !mapping.stripePriceId ||
        !mapping.stripeProductId
      )
        return yield* Effect.fail(unknownEvidence());
      if (
        !captured.operation.scheduleUpdated ||
        !captured.operation.originalScheduleId ||
        captured.operation.pendingKind !== null ||
        captured.operation.accountId !== destination.accountId ||
        captured.operation.livemode !== destination.livemode ||
        !captured.assignment.scheduledFor ||
        item.current_period_start * 1000 < captured.assignment.scheduledFor.getTime()
      )
        return yield* Effect.fail(unknownEvidence());
      const terms: PriceTerms = {
        productId: mapping.stripeProductId,
        amountMinor: captured.target.amountMinor,
        currency,
        interval: billingInterval,
        taxTreatment,
      };
      const applied = yield* verifyAppliedSubscriptionTerms({
        stripe,
        subscriptionId: captured.subscriptionId,
        subscriptionItemId: item.id,
        stripeCustomerId: captured.stripeCustomerId,
        livemode: destination.livemode,
        operationId: input.operationId,
        planVersionId: captured.target.id,
        priceId: mapping.stripePriceId,
        terms,
        billingCycleAnchor: subscription.billing_cycle_anchor,
        now: verifiedAt,
        boundSchedule: { scheduleId: captured.operation.originalScheduleId },
      });
      const invoiceId = resourceId(subscription.latest_invoice);
      if (
        !applied ||
        !invoiceId ||
        applied.periodStartsAt !== new Date(item.current_period_start * 1000).toISOString() ||
        applied.periodEndsAt !== new Date(item.current_period_end * 1000).toISOString()
      )
        return yield* Effect.fail(unknownEvidence());
      const expectedInvoiceRevision = yield* transaction((tx) =>
        readInvoiceRevision(tx, options.tables, invoiceId, destination),
      );
      const evidence = yield* verifySubscriptionEvidence({
        stripe,
        operationId: input.operationId,
        planVersionId: captured.target.id,
        stripeCustomerId: captured.stripeCustomerId,
        productId: mapping.stripeProductId,
        priceId: mapping.stripePriceId,
        terms,
        now: verifiedAt,
        intent: {
          kind: "coverage",
          subscriptionId: captured.subscriptionId,
          subscriptionItemId: item.id,
          invoiceId,
          livemode: destination.livemode,
          expectedPeriod: {
            startsAt: item.current_period_start,
            endsAt: item.current_period_end,
          },
          boundScheduleId: captured.operation.originalScheduleId,
        },
      });
      if (
        !evidence ||
        evidence.status !== "active" ||
        evidence.cancelAtPeriodEnd !== applied.cancelAtPeriodEnd ||
        evidence.subscriptionScheduleId !== applied.subscriptionScheduleId
      )
        return yield* Effect.fail(unknownEvidence());
      return (tx: JazzTransaction) =>
        Effect.gen(function* () {
          yield* revalidateCorrelation(tx);
          const operation = yield* readOperation(tx, options.tables, input.operationId);
          if (operation.outcome === "accepted") return { changed: false, result: acceptedResult };
          if (
            operation.scheduleUpdated !== captured.operation.scheduleUpdated ||
            operation.originalScheduleId !== captured.operation.originalScheduleId ||
            operation.pendingKind !== null
          )
            return yield* Effect.fail(conflict());
          const current = yield* readReconciliation(tx, options.tables, input, operation);
          yield* unchanged(captured, current);
          yield* checkAssignmentObservation(tx, options.tables, initial.observation!);
          const now = yield* DateTime.nowAsDate;
          const completion = yield* completeScheduledPurchase(tx, options.tables, {
            operation: current.operation,
            now,
            evidence: {
              kind: "scheduledService",
              customerRowId: current.operation.customerId,
              planVersionId: current.target.id,
              sourceAssignmentId: current.operation.sourceAssignmentId,
              assignmentId: current.assignment.id,
              verifiedAt: new Date(evidence.verifiedAt),
              coverage: {
                startsAt: new Date(evidence.periodStartsAt),
                endsAt: new Date(evidence.periodEndsAt),
                verifiedAt: new Date(evidence.verifiedAt),
              },
            },
            provider: {
              kind: "paid",
              subscriptionId: current.subscriptionId,
              applied,
              invoice: {
                customerRowId: current.operation.customerId,
                invoice: evidence.invoice,
                expectedRevision: expectedInvoiceRevision,
                scope: destination,
              },
            },
          });
          return { changed: completion.changed, result: acceptedResult };
        });
    }

    // @lat: [[subscriptions#External changes]]
    // Source terms must still match. Status/cancellation alone cannot authorize
    // external Plan import, coverage extension, or a newly paid target.
    yield* verifyPrice(
      stripe,
      item.price,
      captured.sourceTerms.priceId,
      captured.sourcePriceTerms,
    ).pipe(Effect.mapError(unknownEvidence));
    yield* Effect.try({
      try: () =>
        requireEvidence(
          item.price.id === captured.sourceTerms.priceId &&
            item.price.livemode === destination.livemode &&
            subscription.currency === captured.sourcePriceTerms.currency,
        ),
      catch: unknownEvidence,
    });
    if (input.kind === "scheduled") {
      const boundary = captured.assignment.scheduledFor?.getTime();
      if (
        !captured.operation.sourceCancellationConfirmed ||
        captured.operation.pendingKind !== null ||
        captured.operation.accountId !== destination.accountId ||
        captured.operation.livemode !== destination.livemode ||
        resourceId(subscription.schedule) != null ||
        boundary === undefined ||
        item.current_period_end * 1000 !== boundary ||
        (captured.source.endedAt !== null &&
          (subscription.status !== "canceled" ||
            subscription.ended_at === null ||
            subscription.ended_at * 1000 !== boundary)) ||
        !(
          (subscription.status === "active" &&
            subscription.cancel_at_period_end &&
            subscription.cancel_at !== null &&
            subscription.cancel_at * 1000 === boundary) ||
          (subscription.status === "canceled" &&
            subscription.ended_at !== null &&
            subscription.ended_at * 1000 === boundary &&
            boundary <= verifiedAt.getTime())
        )
      )
        return yield* Effect.fail(unknownEvidence());
      return (tx: JazzTransaction) =>
        Effect.gen(function* () {
          yield* revalidateCorrelation(tx);
          const operation = yield* readOperation(tx, options.tables, input.operationId);
          // @lat: [[stripeExecution#Completion and recovery]]
          // Terminal replay must survive resolved provider-request pruning.
          if (operation.outcome === "accepted") return { changed: false, result: acceptedResult };
          if (scheduledFree) {
            if (
              operation.sourceCancellationConfirmed !==
                captured.operation.sourceCancellationConfirmed ||
              operation.pendingKind !== null
            )
              return yield* Effect.fail(conflict());
          }
          const current = yield* readReconciliation(tx, options.tables, input, operation);
          yield* unchanged(captured, current);
          yield* checkAssignmentObservation(tx, options.tables, initial.observation!);
          const now = yield* DateTime.nowAsDate;
          const completion = yield* completeScheduledPurchase(tx, options.tables, {
            operation: current.operation,
            now,
            evidence: {
              kind: "scheduledService",
              customerRowId: current.operation.customerId,
              planVersionId: current.target.id,
              sourceAssignmentId: current.operation.sourceAssignmentId,
              assignmentId: current.assignment.id,
              verifiedAt,
              coverage: null,
              sourceCancellation: {
                assignmentId: current.source.id,
                endsAt: new Date(boundary),
                verifiedAt,
              },
            },
            provider: {
              kind: "free",
              observation: initial.observation!.identity,
              values: {
                status: subscription.status,
                cancelAtPeriodEnd: subscription.cancel_at_period_end,
                appliedTerms: captured.sourceTerms,
                itemPeriods: [
                  {
                    subscriptionItemId: item.id,
                    periodStartAt: new Date(item.current_period_start * 1000).toISOString(),
                    periodEndAt: new Date(item.current_period_end * 1000).toISOString(),
                  },
                ],
              },
            },
          });
          return { changed: completion.changed, result: acceptedResult };
        });
    }

    const endedAt = subscription.status === "canceled" ? subscription.ended_at : null;
    const crossCurrencySource = initial.coverageOwner?.crossCurrency
      ? initial.coverageOwner
      : undefined;
    if (
      // @lat: [[subscriptions#Cross-currency replacement]]
      // The retained operation owns this source. Exact resulting cancellation
      // and paid-period closure do not require mutable metadata provenance.
      (crossCurrencySource
        ? subscription.schedule !== null ||
          item.current_period_end !== crossCurrencySource.boundary ||
          (subscription.status === "active" &&
            (!subscription.cancel_at_period_end ||
              subscription.cancel_at !== crossCurrencySource.boundary)) ||
          (subscription.status === "canceled" &&
            (endedAt !== crossCurrencySource.boundary ||
              subscription.canceled_at === null ||
              !Number.isSafeInteger(subscription.canceled_at) ||
              subscription.canceled_at < item.current_period_start ||
              subscription.canceled_at >= crossCurrencySource.boundary ||
              subscription.cancellation_details?.reason !== "cancellation_requested" ||
              (subscription.cancel_at !== null &&
                subscription.cancel_at !== crossCurrencySource.boundary)))
        : subscription.metadata[operationMetadataKey] !==
            (initial.coverageOwner?.observed.id ?? input.operationId) ||
          subscription.metadata[versionMetadataKey] !==
            (initial.coverageOwner?.observed.planVersionId ?? captured.target.id)) ||
      (subscription.status !== "active" && subscription.status !== "canceled") ||
      (subscription.status === "canceled" &&
        (endedAt === null ||
          !Number.isSafeInteger(endedAt) ||
          endedAt * 1000 > verifiedAt.getTime())) ||
      (subscription.cancel_at_period_end &&
        subscription.status !== "canceled" &&
        subscription.cancel_at !== item.current_period_end) ||
      (subscription.status === "active" &&
        !subscription.cancel_at_period_end &&
        subscription.cancel_at !== null)
    )
      return yield* Effect.fail(unknownEvidence());
    return (tx: JazzTransaction) =>
      Effect.gen(function* () {
        yield* revalidateSourceOwner(tx);
        yield* checkAssignmentObservation(tx, options.tables, initial.observation!);
        const operation = yield* readOperation(tx, options.tables, input.operationId);
        const current = yield* readReconciliation(tx, options.tables, input, operation);
        yield* unchanged(captured, current);
        const now = yield* DateTime.nowAsDate;
        if (
          endedAt === null &&
          !subscription.cancel_at_period_end &&
          resourceId(subscription.schedule) != null
        )
          return yield* Effect.fail(conflict());
        const completion = yield* completeAssignmentLifecycle(
          tx,
          options.tables,
          current.assignment.id,
          {
            now,
            occupancy: purchaseCompletionStore(options.tables),
            occupiedPlanVersions: (tx, customerId) =>
              occupiedPlanVersions(tx, options.tables, customerId),
            evidence: {
              customerRowId: current.operation.customerId,
              planVersionId: current.assignment.planVersionId,
              purchaseId: input.operationId,
              verifiedAt,
              ...(endedAt !== null
                ? { kind: "terminated" as const, terminatedAt: new Date(endedAt * 1000) }
                : {
                    kind: "cutoff" as const,
                    endsAt: subscription.cancel_at_period_end
                      ? new Date(item.current_period_end * 1000)
                      : null,
                  }),
            },
          },
        );
        yield* acceptAssignmentObservation(tx, options.tables, initial.observation!.identity, {
          status: subscription.status,
          cancelAtPeriodEnd: subscription.cancel_at_period_end,
          subscriptionScheduleId: resourceId(subscription.schedule) ?? null,
          itemPeriods: [
            {
              subscriptionItemId: item.id,
              periodStartAt: new Date(item.current_period_start * 1000).toISOString(),
              periodEndAt: new Date(item.current_period_end * 1000).toISOString(),
            },
          ],
        });
        return {
          changed:
            completion.changed ||
            (endedAt === null &&
              current.operation.cancelAtPeriodEnd !== subscription.cancel_at_period_end),
          result: acceptedResult,
        };
      });
  });
});

export const prepareSubscriptionReconciliation = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  requested: ReconciliationInput,
  expected?: ReconciliationIdentity,
) {
  const prepare = yield* bindSubscriptionReconciliation(options, requested, expected);
  return yield* prepare;
});

const unchanged = Effect.fnUntraced(function* (
  captured: Effect.Success<ReturnType<typeof readReconciliation>>,
  current: Effect.Success<ReturnType<typeof readReconciliation>>,
) {
  if (
    current.operation.observationRevision !== captured.operation.observationRevision ||
    current.operation.outcome !== captured.operation.outcome ||
    current.operation.resultAssignmentId !== captured.operation.resultAssignmentId ||
    current.operation.pendingKind !== captured.operation.pendingKind ||
    current.operation.pendingSenderRevision !== captured.operation.pendingSenderRevision ||
    !samePendingInputs(current.operation, captured.operation) ||
    current.operation.clearancePhase !== captured.operation.clearancePhase ||
    current.operation.cancelAtPeriodEnd !== captured.operation.cancelAtPeriodEnd ||
    current.operation.subscriptionScheduleId !== captured.operation.subscriptionScheduleId ||
    current.operation.sourceAssignmentId !== captured.operation.sourceAssignmentId ||
    current.operation.sourceSubscriptionId !== captured.operation.sourceSubscriptionId ||
    current.assignment.id !== captured.assignment.id ||
    current.subscriptionId !== captured.subscriptionId ||
    current.stripeCustomerId !== captured.stripeCustomerId ||
    current.scope !== captured.scope ||
    current.sourceTerms.subscriptionItemId !== captured.sourceTerms.subscriptionItemId ||
    current.sourceTerms.priceId !== captured.sourceTerms.priceId ||
    current.source.effectiveAt?.getTime() !== captured.source.effectiveAt?.getTime() ||
    current.source.endedAt?.getTime() !== captured.source.endedAt?.getTime() ||
    current.assignment.effectiveAt?.getTime() !== captured.assignment.effectiveAt?.getTime() ||
    current.assignment.endedAt?.getTime() !== captured.assignment.endedAt?.getTime() ||
    current.assignment.coverageStartsAt?.getTime() !==
      captured.assignment.coverageStartsAt?.getTime() ||
    current.assignment.coverageEndsAt?.getTime() !==
      captured.assignment.coverageEndsAt?.getTime() ||
    current.assignment.scheduledFor?.getTime() !== captured.assignment.scheduledFor?.getTime() ||
    current.targetMapping?.stripePriceId !== captured.targetMapping?.stripePriceId ||
    current.targetMapping?.stripeProductId !== captured.targetMapping?.stripeProductId ||
    current.target.id !== captured.target.id ||
    current.target.amountMinor !== captured.target.amountMinor ||
    current.target.currency !== captured.target.currency ||
    current.target.billingInterval !== captured.target.billingInterval ||
    current.target.taxTreatment !== captured.target.taxTreatment ||
    current.sourcePriceTerms.productId !== captured.sourcePriceTerms.productId ||
    current.sourcePriceTerms.amountMinor !== captured.sourcePriceTerms.amountMinor ||
    current.sourcePriceTerms.currency !== captured.sourcePriceTerms.currency ||
    current.sourcePriceTerms.interval !== captured.sourcePriceTerms.interval ||
    current.sourcePriceTerms.taxTreatment !== captured.sourcePriceTerms.taxTreatment
  )
    return yield* Effect.fail(conflict());
});

const unavailableLifecycleClaim = () =>
  new SynzaError({ code: "CONFLICT", message: "Webhook processing ownership is unavailable." });

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Receipt ownership cannot authorize another operation or mutable input.
export const consumeSubscriptionUpdate = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & {
    readonly tables: PaidPurchaseTables & WebhookTables & SubscriptionReadTables;
    readonly on?: SubscriptionCallbacks | undefined;
  },
  input: { readonly eventRowId: string; readonly claimId: string },
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const on = options.on ? { ...options.on } : undefined;
  const initial = yield* billingTransaction(options.db, (tx) =>
    readWebhookClaim(tx, options.tables, input),
  ).pipe(Effect.mapError(webhookStorageError));
  if (initial.status === "processed") return { changed: false };
  const { processingInput } = initial;
  if (processingInput.kind !== "lifecycle") return yield* Effect.fail(unavailableLifecycleClaim());
  const accept = yield* prepareSubscriptionReconciliation(
    options,
    { kind: processingInput.kind, operationId: processingInput.operationId },
    processingInput,
  );
  const accepted = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readWebhookClaim(tx, options.tables, input);
      if (current.status === "processed") return { changed: false, customerId: null };
      if (!sameWebhookProcessingInput(initial.processingInput, current.processingInput))
        return yield* Effect.fail(
          new SynzaError({
            code: "CONFLICT",
            message: "Stored webhook input changed.",
          }),
        );
      const result = yield* accept(tx);
      const operations = yield* tx.all(
        options.tables.synza_purchases.where({ id: processingInput.operationId }),
      );
      const operation = operations[0];
      if (operations.length !== 1 || !operation)
        return yield* Effect.fail(unavailableLifecycleClaim());
      const customers = yield* tx.all(
        options.tables.synza_customers.where({ id: operation.customerId }),
      );
      const customer = customers[0];
      if (customers.length !== 1 || !customer)
        return yield* Effect.fail(unavailableLifecycleClaim());
      yield* markWebhookProcessed(tx, options.tables, input.eventRowId);
      return { changed: result.changed, customerId: customer.customerId };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
  if (accepted.changed && accepted.customerId !== null)
    yield* notifySubscriptionChange(
      { ...options, on, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
      accepted.customerId,
    );
  return { changed: accepted.changed };
});

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Original invoice identity selects the coverage verifier. It does not import
// current terms, activate upgrades, or project arbitrary invoices.
export const consumeInvoicePaid = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables & WebhookTables },
  input: { readonly eventRowId: string; readonly claimId: string },
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const initial = yield* billingTransaction(options.db, (tx) =>
    readWebhookClaim(tx, options.tables, input),
  ).pipe(Effect.mapError(webhookStorageError));
  if (initial.status === "processed") return { changed: false };
  const { processingInput } = initial;
  if (processingInput.kind !== "invoicePaid")
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Stored webhook does not establish a supported renewal.",
      }),
    );
  const prepare = yield* bindSubscriptionReconciliation(
    options,
    {
      kind: "coverage",
      operationId: processingInput.operationId,
      invoiceId: processingInput.invoiceId,
    },
    processingInput,
  );
  const observation = yield* prepareInvoiceObservation(options, processingInput);
  const accept = yield* prepare;
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readWebhookClaim(tx, options.tables, input);
      if (current.status === "processed") return { changed: false };
      if (!sameWebhookProcessingInput(processingInput, current.processingInput))
        return yield* Effect.fail(
          new SynzaError({
            code: "CONFLICT",
            message: "Stored webhook input changed.",
          }),
        );
      const result = yield* observation.accept(tx, accept(tx));
      yield* markWebhookProcessed(tx, options.tables, input.eventRowId);
      return { changed: result.changed };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
}, retryInvoiceObservation);
