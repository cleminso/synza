import { DateTime, Effect, Equal, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  selectPaidPurchaseTransition,
  type SubscriptionTables,
  notifySubscriptionChange,
  type SubscriptionCallbacks,
} from "synza/subscription";

import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { resourceId } from "#provider/resources.ts";
import { stripeDestination } from "#provider/scope.ts";
import type { PurchaseExecutionConfig } from "#purchases/execution.ts";
import { acceptedCreators, readPurchaseOperations } from "#purchases/readState.ts";
import {
  transitionOperationMetadataKey,
  transitionRequestMetadataKey,
  transitionVersionMetadataKey,
} from "#purchases/requests.ts";
import { readPreparedSource } from "#purchases/sourceFacts.ts";
import type { PaidPurchaseTables } from "#purchases/sourceState.ts";
import { occupiedPlanVersions } from "#purchases/state.ts";
import { completeAssignmentLifecycle, purchaseCompletionStore } from "#purchases/state.ts";
import {
  checkOperationCorrelation,
  purchaseActionRequestId,
  retireAcceptedAction,
  verifiedPaidRequestCorrelation,
  readMappedAppliedTerms,
} from "#purchases/state.ts";
import { clearPurchaseAction, readPurchaseActionIdentity } from "#purchases/state.ts";
import {
  acceptAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
} from "#subscriptions/observations.ts";
import { webhookStorageError } from "#webhooks/inbox.ts";
import { webhookCompletionError, type WebhookProcessingFailure } from "#webhooks/inbox.ts";
import { markWebhookProcessed, readWebhookClaim, type WebhookTables } from "#webhooks/inbox.ts";
import type { WebhookProcessingInput } from "#webhooks/input.ts";
import { sameWebhookProcessingInput } from "#webhooks/input.ts";

import { makeSubscriptionRead, type SubscriptionReadTables } from "./read.ts";

type ScheduleInput = Extract<WebhookProcessingInput, { kind: "schedule" }>;
type Tables = PaidPurchaseTables;
export type ScheduleReconciliationOptions = PurchaseExecutionConfig & {
  readonly tables: Tables;
};
const unknownEvidence = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish the original schedule outcome.",
  });
function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw unknownEvidence();
}
const readStripe = <A>(read: () => Promise<A>) =>
  Effect.tryPromise({ try: read, catch: unknownEvidence });

const observedMetadata = (value: Record<string, string> | null | undefined) => ({
  operationId: value?.[transitionOperationMetadataKey] ?? null,
  planVersionId: value?.[transitionVersionMetadataKey] ?? null,
  requestId: value?.[transitionRequestMetadataKey] ?? null,
});
type ScheduleTerms = ReturnType<typeof observedTerms>;

// @lat: [[stripe#Operation identity and correlation]]
// A creation event can precede metadata. Its original request key, not a newest
// subscription lookup, binds that event to the captured operation.
const readBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  input: ScheduleInput,
) {
  const identity = input;
  const associated = yield* tx.all(
    tables.synza_stripe_customer.where({
      stripeCustomerId: identity.stripeCustomerId,
    }),
  );
  if (associated.length !== 1 || !associated[0]) return yield* Effect.fail(unknownEvidence());
  const customerRows = yield* tx.all(
    tables.synza_customers.where({ id: associated[0].customerId }),
  );
  const customer = customerRows[0];
  if (customerRows.length !== 1 || !customer || customer.removalId !== null)
    return yield* Effect.fail(unknownEvidence());
  const operations = yield* readPurchaseOperations(tx, tables, { customerId: customer.id });
  const candidatesByIdentity =
    input.operationId === null
      ? operations
      : operations.filter((operation) => operation.id === input.operationId);
  const decoded = yield* Effect.forEach(candidatesByIdentity, (operation) =>
    Effect.gen(function* () {
      const request = yield* readPurchaseActionIdentity(operation).pipe(
        Effect.mapError(unknownEvidence),
      );
      yield* checkOperationCorrelation(operation, request).pipe(Effect.mapError(unknownEvidence));
      return { operation, request };
    }),
  );
  const exactCreation =
    input.requestKey === null
      ? []
      : decoded.filter(
          ({ operation, request }) =>
            (operation.scheduleCreated &&
              purchaseActionRequestId(operation, "createSchedule") === input.requestKey) ||
            (request?.step === "createSchedule" && request.requestId === input.requestKey),
        );
  // A creation key identifies one execution even when later operations reuse
  // its schedule. Resource-only correlation must not override a conflicting key.
  const candidates =
    exactCreation.length > 0 ||
    (input.type === "subscription_schedule.created" && input.requestKey !== null)
      ? exactCreation
      : decoded.filter(
          ({ operation, request }) =>
            input.operationId !== null ||
            operation.originalScheduleId === input.scheduleId ||
            (request?.step === "createSchedule" && request.observedResourceId === input.scheduleId),
        );
  const binding = candidates[0];
  if (candidates.length !== 1 || !binding) return yield* Effect.fail(unknownEvidence());
  const { operation, request } = binding;
  if (request && !request.senderRevision) return yield* Effect.fail(unknownEvidence());
  const targetVersions = yield* tx.all(
    tables.synza_products.where({ id: operation.planVersionId }).orderBy("version", "desc"),
  );
  const targetVersion = targetVersions[0];
  const subscriptions: SubscriptionTables["synza_subscriptions"] = tables.synza_subscriptions;
  const assignments = yield* tx.all(subscriptions.where({ customerId: customer.id }));
  const target = assignments.find((row) => row.id === operation.resultAssignmentId);
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  const sourceVersions = source
    ? yield* tx.all(
        tables.synza_products.where({ id: source.planVersionId }).orderBy("version", "desc"),
      )
    : [];
  const sourceOperations = acceptedCreators(operations, source?.id ?? "");
  const targetMappings = yield* tx.all(
    tables.synza_stripe_product.where({ planVersionId: operation.planVersionId }),
  );
  if (
    operation.requestedTransition !== "selectPlan" ||
    !["unresolved", "scheduled", "accepted"].includes(operation.outcome) ||
    targetVersions.length !== 1 ||
    sourceVersions.length !== 1 ||
    !targetVersion ||
    targetVersion.amountMinor === null ||
    targetVersion.planId !== operation.requestedPlanId ||
    !source ||
    sourceOperations.length !== 1 ||
    sourceOperations[0]?.subscriptionId !== operation.sourceSubscriptionId ||
    sourceOperations.some((row) => row.planVersionId !== source.planVersionId) ||
    !operation.sourceSubscriptionId ||
    (target &&
      (target.planVersionId !== targetVersion.id || target.sourceAssignmentId !== source.id)) ||
    (operation.resultAssignmentId !== null && !target) ||
    targetMappings.length !== 1 ||
    !targetMappings[0]?.stripePriceId ||
    targetMappings[0].publicationScope !== `${identity.accountId}:${identity.livemode}` ||
    (input.planVersionId !== null && input.planVersionId !== operation.planVersionId) ||
    operation.accountId !== input.accountId ||
    operation.livemode !== input.livemode ||
    (operation.originalScheduleId !== null && operation.originalScheduleId !== input.scheduleId) ||
    (input.subscriptionId !== null && input.subscriptionId !== operation.sourceSubscriptionId) ||
    (input.releasedSubscriptionId !== null &&
      input.releasedSubscriptionId !== operation.sourceSubscriptionId)
  )
    return yield* Effect.fail(unknownEvidence());
  // The assignment creator owns the applied item. Resume receipts do not attest
  // provider observations and cannot become competing source owners.
  const { applied: sourceTerms, mapping: sourceMapping } = yield* readMappedAppliedTerms(
    tx,
    tables,
    sourceOperations[0]!,
  ).pipe(Effect.mapError(unknownEvidence));
  const sourcePriceId = sourceTerms.priceId;
  const targetPriceId = targetMappings[0].stripePriceId;
  const completed =
    operation.outcome === "accepted" ||
    (target !== undefined && target.endedAt !== null && target.effectiveAt === null);
  if (
    !completed &&
    (selectPaidPurchaseTransition(
      sourceVersions[0]!,
      targetVersion,
      false,
      operation.replacementTiming,
    ) !== "schedule" ||
      operation.upgradeInvoiceId !== null ||
      operation.preparedSourceInvoiceId !== null ||
      request?.step === "upgrade" ||
      request?.step === "configureCardCollection")
  )
    return yield* Effect.fail(unknownEvidence());
  if (request) {
    if (
      request.accountId !== identity.accountId ||
      request.livemode !== identity.livemode ||
      !request.firstAttemptAt
    )
      return yield* Effect.fail(unknownEvidence());
  }
  const create = request?.step === "createSchedule" ? request : undefined;
  const update = request?.step === "updateSchedule" ? request : undefined;
  if (
    (create &&
      create.observedResourceId !== undefined &&
      create.observedResourceId !== input.scheduleId) ||
    (input.operationId === null &&
      operation.originalScheduleId !== input.scheduleId &&
      create?.observedResourceId !== input.scheduleId &&
      (input.requestKey === null ||
        ((!operation.scheduleCreated ||
          purchaseActionRequestId(operation, "createSchedule") !== input.requestKey) &&
          create?.requestId !== input.requestKey))) ||
    (update && operation.originalScheduleId !== input.scheduleId)
  )
    return yield* Effect.fail(unknownEvidence());
  const capture = Effect.gen(function* () {
    if (completed) {
      if (
        operation.originalScheduleId !== input.scheduleId ||
        !operation.scheduleUpdated ||
        (input.metadataRequestId !== null &&
          input.metadataRequestId !== purchaseActionRequestId(operation, "updateSchedule")) ||
        (input.type === "subscription_schedule.created" &&
          (!operation.scheduleCreated ||
            input.requestKey !== purchaseActionRequestId(operation, "createSchedule")))
      )
        return yield* Effect.fail(unknownEvidence());
      return { kind: "completed" as const, create, update };
    }
    if (!update) {
      if (!create && operation.scheduleUpdated) {
        const boundary = operation.preparedSourcePeriodEndsAt?.getTime();
        const startsAt = operation.preparedSourcePeriodStartsAt?.getTime();
        const start = boundary === undefined ? Option.none() : DateTime.make(boundary);
        if (
          boundary === undefined ||
          startsAt === undefined ||
          Option.isNone(start) ||
          !targetVersion.billingInterval
        )
          return yield* Effect.fail(unknownEvidence());
        return {
          kind: "configured" as const,
          create,
          update,
          metadata: {
            operationId: operation.id,
            planVersionId: operation.planVersionId,
            requestId: purchaseActionRequestId(operation, "updateSchedule"),
          },
          expectedEnd:
            DateTime.toEpochMillis(
              DateTime.add(
                start.value,
                targetVersion.billingInterval === "month" ? { months: 1 } : { years: 1 },
              ),
            ) / 1000,
          boundary: boundary / 1000,
          sourceStartsAt: startsAt / 1000,
          sourcePriceId,
          targetPriceId,
        };
      }
      if (!create) return yield* Effect.fail(unknownEvidence());
      return { kind: "creation" as const, create };
    }
    const source = yield* Effect.try({
      try: () => readPreparedSource(operation, true),
      catch: unknownEvidence,
    });
    const start = DateTime.make(source.boundary * 1000);
    const metadata = {
      operationId: operation.id,
      planVersionId: operation.planVersionId,
      requestId: update.requestId,
    };
    if (
      Option.isNone(start) ||
      !targetVersion.billingInterval ||
      (target && target.scheduledFor?.getTime() !== source.boundary * 1000)
    )
      return yield* Effect.fail(unknownEvidence());
    const expectedEnd =
      DateTime.toEpochMillis(
        DateTime.add(
          start.value,
          targetVersion.billingInterval === "month" ? { months: 1 } : { years: 1 },
        ),
      ) / 1000;
    return {
      kind: "configured" as const,
      create,
      update,
      metadata,
      expectedEnd,
      boundary: source.boundary,
      sourceStartsAt: source.periodStartsAt,
      sourcePriceId,
      targetPriceId,
    };
  });
  return {
    operation,
    request,
    captured: yield* capture,
    target,
    source,
    sourceOperations,
    customer,
    sourceTerms,
    sourcePriceId,
    // Recheck all captured local evidence after provider reads. A concurrent
    // superseding command must not be erased by a stale closure observation.
    snapshot: {
      operation,
      target,
      source,
      sourceOperations,
      targetVersion,
      sourceVersion: sourceVersions[0],
      sourceMapping,
      targetMappings,
      customer,
      associated,
    },
  };
});

type Binding = Effect.Success<ReturnType<typeof readBinding>>;
type Configured = Extract<Binding["captured"], { kind: "configured" }>;

const matchesConfigured = (schedule: ScheduleTerms, captured: Configured) =>
  schedule.endBehavior === "release" &&
  schedule.phases.length === 2 &&
  schedule.phases.every((phase, index) => {
    return (
      (index === 0
        ? phase.startsAt <= captured.sourceStartsAt
        : phase.startsAt === captured.boundary) &&
      phase.endsAt === (index === 0 ? captured.boundary : captured.expectedEnd) &&
      phase.items.length === 1 &&
      phase.items[0]?.priceId === (index === 0 ? captured.sourcePriceId : captured.targetPriceId) &&
      phase.items[0]?.quantity === 1
    );
  });

function observedTerms(schedule: Stripe.SubscriptionSchedule) {
  return {
    endBehavior: schedule.end_behavior,
    metadata: observedMetadata(schedule.metadata),
    phases: schedule.phases.map((phase) => ({
      startsAt: phase.start_date,
      endsAt: phase.end_date,
      metadata: observedMetadata(phase.metadata),
      items: phase.items.map((item) => ({
        priceId: resourceId(item.price),
        quantity: item.quantity ?? null,
      })),
    })),
  };
}

const closureAt = (schedule: Stripe.SubscriptionSchedule) =>
  schedule.status === "released"
    ? schedule.released_at
    : schedule.status === "canceled"
      ? schedule.canceled_at
      : null;
const isTerminal = (schedule: Stripe.SubscriptionSchedule) =>
  schedule.status === "released" ||
  schedule.status === "completed" ||
  schedule.status === "canceled";

// Strict pre-boundary closure excludes even transient target application.
// Later closure is not negative payment proof.
function canRetireTarget(
  binding: Binding,
  schedule: Stripe.SubscriptionSchedule,
  endedAt: number | null,
  now: Date,
) {
  const { captured, target } = binding;
  const closedAt = closureAt(schedule);
  return (
    captured.kind === "configured" &&
    target?.effectiveAt === null &&
    target.endedAt === null &&
    schedule.subscription === null &&
    (schedule.status === "released"
      ? resourceId(schedule.released_subscription) === binding.operation.sourceSubscriptionId
      : endedAt !== null && endedAt === closedAt) &&
    closedAt !== null &&
    Number.isSafeInteger(closedAt) &&
    closedAt >= captured.sourceStartsAt &&
    closedAt < captured.boundary &&
    closedAt * 1000 <= now.getTime() &&
    (!binding.request ||
      (binding.request.observedResourceId !== undefined &&
        !!binding.request.senderRevision &&
        binding.request.firstAttemptAt.getTime() <= closedAt * 1000))
  );
}

const readSourceSubscription = (
  stripe: Stripe,
  binding: Binding,
  event: ScheduleInput,
  status: "active" | "canceled",
  verifiedAt: Date,
) =>
  readStripe(async () => {
    const { captured } = binding;
    requireEvidence(captured.kind === "configured");
    const subscription = await stripe.subscriptions.retrieve(
      binding.operation.sourceSubscriptionId!,
      {},
      stripeRequestOptions,
    );
    requireEvidence(
      Array.isArray(subscription.items?.data) &&
        subscription.items.has_more === false &&
        subscription.items.data.every(
          (item) =>
            item !== null &&
            typeof item === "object" &&
            item.price !== null &&
            typeof item.price === "object",
        ),
    );
    const item = subscription.items.data[0];
    requireEvidence(
      subscription.id === binding.operation.sourceSubscriptionId &&
        resourceId(subscription.customer) === event.stripeCustomerId &&
        subscription.livemode === event.livemode &&
        subscription.status === status &&
        subscription.collection_method === "charge_automatically" &&
        subscription.schedule === null &&
        subscription.pending_update === null &&
        subscription.pause_collection === null &&
        subscription.trial_end === null &&
        subscription.items.data.length === 1 &&
        item?.id === binding.sourceTerms.subscriptionItemId &&
        item.quantity === 1 &&
        item.price.id === binding.sourcePriceId &&
        item.current_period_start === captured.sourceStartsAt &&
        item.current_period_end === captured.boundary,
    );
    requireEvidence(
      status === "active"
        ? !subscription.cancel_at_period_end && subscription.cancel_at === null
        : subscription.ended_at !== null &&
            Number.isSafeInteger(subscription.ended_at) &&
            subscription.ended_at >= captured.sourceStartsAt &&
            subscription.ended_at * 1000 <= verifiedAt.getTime(),
    );
    return subscription;
  });

const readProviderFacts = Effect.fnUntraced(function* (
  stripe: Stripe,
  binding: Binding,
  event: ScheduleInput,
) {
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(unknownEvidence),
  );
  if (destination.accountId !== event.accountId || destination.livemode !== event.livemode)
    return yield* Effect.fail(unknownEvidence());
  const { schedule, terms } = yield* readStripe(async () => {
    const schedule = await stripe.subscriptionSchedules.retrieve(
      event.scheduleId,
      {},
      stripeRequestOptions,
    );
    // Normalize provider-owned collections inside the failure boundary.
    return { schedule, terms: observedTerms(schedule) };
  });
  const verifiedAt = yield* DateTime.nowAsDate;
  const terminalAt = schedule.status === "completed" ? schedule.completed_at : closureAt(schedule);
  if (
    schedule.id !== event.scheduleId ||
    schedule.livemode !== destination.livemode ||
    resourceId(schedule.customer) !== event.stripeCustomerId ||
    (schedule.subscription !== null &&
      resourceId(schedule.subscription) !== binding.operation.sourceSubscriptionId) ||
    (schedule.released_subscription !== null &&
      resourceId(schedule.released_subscription) !== binding.operation.sourceSubscriptionId) ||
    (terminalAt !== null &&
      (!Number.isSafeInteger(terminalAt) ||
        terminalAt < 0 ||
        terminalAt * 1000 > verifiedAt.getTime())) ||
    (schedule.status === "completed" && terminalAt === null) ||
    (schedule.status === "released" && terminalAt === null)
  )
    return yield* Effect.fail(unknownEvidence());
  const { captured } = binding;
  if (
    captured.update &&
    captured.update.observedResourceId === undefined &&
    event.requestKey !== captured.update.requestId
  )
    return yield* Effect.fail(unknownEvidence());
  if (captured.kind === "configured") {
    if (
      !matchesConfigured(terms, captured) ||
      schedule.phases.some(
        (phase, index) =>
          phase.proration_behavior !== "none" ||
          (index === 1 &&
            (phase.billing_cycle_anchor !== "phase_start" ||
              (phase.collection_method ?? schedule.default_settings?.collection_method) !==
                "charge_automatically")),
      )
    )
      return yield* Effect.fail(unknownEvidence());
    // Creation correlation is independent of historical phase conformity.
    if (
      event.type === "subscription_schedule.created" &&
      event.requestKey !==
        (binding.operation.scheduleCreated
          ? purchaseActionRequestId(binding.operation, "createSchedule")
          : captured.create?.requestId)
    )
      return yield* Effect.fail(unknownEvidence());
  } else if (captured.kind === "creation") {
    // Only the from_subscription creation is supported before configuration.
    // No target metadata is required at that provider step.
    if (
      event.type !== "subscription_schedule.created" ||
      event.requestKey !== captured.create.requestId ||
      schedule.status !== "active" ||
      resourceId(schedule.subscription) !== binding.operation.sourceSubscriptionId ||
      schedule.phases.length !== 1 ||
      schedule.phases[0]?.items.length !== 1 ||
      resourceId(schedule.phases[0].items[0]?.price) !== binding.sourcePriceId ||
      schedule.phases[0].items[0]?.quantity !== 1
    )
      return yield* Effect.fail(unknownEvidence());
  } else return yield* Effect.fail(unknownEvidence());
  let sourceTermination: {
    readonly subscription: Stripe.Subscription;
    readonly endedAt: number;
  } | null = null;
  if (captured.kind === "configured" && isTerminal(schedule)) {
    if (!binding.target) return yield* Effect.fail(unknownEvidence());
    if (
      schedule.status === "canceled" &&
      !(binding.target.effectiveAt !== null && binding.source.endedAt !== null)
    ) {
      // A canceled schedule prompts the read; only the exact Subscription and
      // item establish termination.
      const subscription = yield* readSourceSubscription(
        stripe,
        binding,
        event,
        "canceled",
        verifiedAt,
      );
      sourceTermination = { subscription, endedAt: subscription.ended_at! };
    }
    if (canRetireTarget(binding, schedule, sourceTermination?.endedAt ?? null, verifiedAt)) {
      if (sourceTermination === null)
        yield* readSourceSubscription(stripe, binding, event, "active", verifiedAt);
    }
  }
  return { schedule, verifiedAt, sourceTermination };
});

type ProviderFacts = Effect.Success<ReturnType<typeof readProviderFacts>>;
type Decision = {
  readonly confirmedRequest: Binding["request"];
  readonly sourceTermination: ProviderFacts["sourceTermination"];
  readonly targetClosure: "unchanged" | "retire" | "unverified";
};
function decideSchedule(binding: Binding, facts: ProviderFacts): Decision | null {
  const { captured, target } = binding;
  if (captured.kind === "completed") return null;
  const { schedule, sourceTermination } = facts;
  const confirmedRequest = captured.kind === "creation" ? captured.create : captured.update;
  if (captured.kind === "creation" || !isTerminal(schedule)) {
    if (schedule.status !== "active" && schedule.status !== "not_started") return null;
    return { confirmedRequest, sourceTermination: null, targetClosure: "unchanged" };
  }
  if (!target) return null;
  if (target.effectiveAt !== null || target.endedAt !== null)
    return { confirmedRequest, sourceTermination, targetClosure: "unchanged" };
  if (canRetireTarget(binding, schedule, sourceTermination?.endedAt ?? null, facts.verifiedAt))
    return { confirmedRequest, sourceTermination, targetClosure: "retire" };
  // Uncertain payment preserves target intent, not a separately verified source.
  return sourceTermination === null
    ? null
    : {
        confirmedRequest,
        sourceTermination,
        targetClosure: "unverified",
      };
}

const acceptScheduleReconciliation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  event: ScheduleInput,
  binding: Binding,
  facts: ProviderFacts,
  decision: Decision,
) {
  const { schedule, verifiedAt } = facts;
  const { confirmedRequest, sourceTermination, targetClosure } = decision;
  const current = yield* readBinding(tx, tables, event);
  if (!Equal.equals(current.snapshot, binding.snapshot))
    return yield* Effect.fail(unknownEvidence());
  const now = yield* DateTime.nowAsDate;
  const unresolved =
    confirmedRequest?.observedResourceId === undefined ? confirmedRequest : undefined;
  if (unresolved || targetClosure !== "unchanged") {
    let correlatedOperation = current.operation;
    if (confirmedRequest) {
      const correlation = yield* Effect.try({
        try: () =>
          verifiedPaidRequestCorrelation(correlatedOperation, confirmedRequest, schedule.id),
        catch: unknownEvidence,
      });
      correlatedOperation = { ...correlatedOperation, ...correlation };
    }
    yield* tx.update(tables.synza_stripe_subscription, current.operation.stripeId, {
      originalScheduleId: correlatedOperation.originalScheduleId,
      scheduleCreated: correlatedOperation.scheduleCreated,
      scheduleUpdated: correlatedOperation.scheduleUpdated,
      ...(confirmedRequest
        ? confirmedRequest.senderRevision
          ? clearPurchaseAction
          : {}
        : retireAcceptedAction(correlatedOperation)),
    });
  }
  let coreChanged = false;
  if (targetClosure === "retire") {
    if (!current.target || current.target.effectiveAt !== null || current.target.endedAt !== null)
      return yield* Effect.fail(unknownEvidence());
    const completion = yield* completeAssignmentLifecycle(tx, tables, current.target.id, {
      now,
      occupancy: purchaseCompletionStore(tables),
      occupiedPlanVersions: (tx, customerId) => occupiedPlanVersions(tx, tables, customerId),
      evidence: {
        kind: "scheduleClosed",
        customerRowId: current.customer.id,
        planVersionId: current.target.planVersionId,
        purchaseId: current.operation.id,
        verifiedAt,
        ...(sourceTermination
          ? {
              sourceTermination: {
                assignmentId: current.source.id,
                planVersionId: current.source.planVersionId,
                terminatedAt: new Date(sourceTermination.endedAt * 1000),
              },
            }
          : {}),
      },
    });
    coreChanged = completion.changed;
  } else if (sourceTermination) {
    const completion = yield* completeAssignmentLifecycle(tx, tables, current.source.id, {
      now,
      occupancy: purchaseCompletionStore(tables),
      occupiedPlanVersions: (tx, customerId) => occupiedPlanVersions(tx, tables, customerId),
      evidence: {
        kind: "terminated",
        customerRowId: current.customer.id,
        planVersionId: current.source.planVersionId,
        purchaseId: current.operation.id,
        verifiedAt,
        terminatedAt: new Date(sourceTermination.endedAt * 1000),
      },
    });
    coreChanged = completion.changed;
  }
  if (sourceTermination !== null) {
    const { subscription } = sourceTermination;
    yield* acceptAssignmentObservation(
      tx,
      tables,
      {
        customerId: current.customer.id,
        assignmentId: current.source.id,
        planVersionId: current.source.planVersionId,
        subscriptionId: current.operation.sourceSubscriptionId!,
      },
      {
        appliedTerms: current.sourceTerms,
        status: subscription.status,
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        subscriptionScheduleId: null,
        itemPeriods: [
          {
            subscriptionItemId: current.sourceTerms.subscriptionItemId,
            periodStartAt: new Date(
              subscription.items.data[0]!.current_period_start * 1000,
            ).toISOString(),
            periodEndAt: new Date(
              subscription.items.data[0]!.current_period_end * 1000,
            ).toISOString(),
          },
        ],
      },
    );
  }
  return { changed: coreChanged };
});

// @lat: [[stripe#Subscription operations]]
// Schedule observations verify retained intent only. They never execute phases,
// activate targets, or use a terminal schedule as proof of source termination.
export const prepareScheduleReconciliation = Effect.fnUntraced(function* (
  options: ScheduleReconciliationOptions,
  event: ScheduleInput,
) {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(webhookStorageError));
  const { binding, observation } = yield* transaction((tx) =>
    Effect.gen(function* () {
      const binding = yield* readBinding(tx, options.tables, event);
      const observation = yield* readAssignmentObservation(tx, options.tables, {
        customerId: binding.customer.id,
        assignmentId: binding.source.id,
        planVersionId: binding.source.planVersionId,
        subscriptionId: binding.operation.sourceSubscriptionId!,
      });
      return { binding, observation };
    }),
  );
  if (binding.captured.kind === "completed") {
    return {
      customerId: binding.customer.customerId,
      accept: (tx: JazzTransaction) =>
        Effect.gen(function* () {
          const current = yield* readBinding(tx, options.tables, event);
          if (!Equal.equals(current.snapshot, binding.snapshot))
            return yield* Effect.fail(unknownEvidence());
          return { changed: false };
        }),
    };
  }
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const facts = yield* readProviderFacts(stripe, binding, event);
  const decision = decideSchedule(binding, facts);
  if (decision === null) return yield* Effect.fail(unknownEvidence());
  return {
    customerId: binding.customer.customerId,
    // Provider verification stays outside the caller's database-only retries.
    // Acceptance rechecks retained evidence before changing domain state.
    accept: (tx: JazzTransaction) =>
      Effect.gen(function* () {
        yield* checkAssignmentObservation(tx, options.tables, observation);
        return yield* acceptScheduleReconciliation(
          tx,
          options.tables,
          event,
          binding,
          facts,
          decision,
        );
      }),
  };
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Core effects and receipt completion share the caller's acceptance boundary.
export const consumeScheduleNotification = Effect.fnUntraced(function* (
  options: Omit<ScheduleReconciliationOptions, "tables"> & {
    readonly tables: ScheduleReconciliationOptions["tables"] &
      WebhookTables &
      SubscriptionReadTables;
    readonly on?: SubscriptionCallbacks | undefined;
  },
  input: { readonly eventRowId: string; readonly claimId: string },
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const initial = yield* billingTransaction(options.db, (tx) =>
    readWebhookClaim(tx, options.tables, input),
  ).pipe(Effect.mapError(webhookStorageError));
  if (initial.status === "processed") return { changed: false };
  const event = initial.processingInput;
  if (event.kind !== "schedule")
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "The schedule claim is unavailable.",
      }),
    );
  const prepared = yield* prepareScheduleReconciliation(options, event);
  const accepted = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readWebhookClaim(tx, options.tables, input);
      if (current.status === "processed") return { changed: false };
      if (!sameWebhookProcessingInput(event, current.processingInput))
        return yield* Effect.fail(
          new SynzaError({
            code: "CONFLICT",
            message: "Stored webhook input changed.",
          }),
        );
      const result = yield* prepared.accept(tx);
      yield* markWebhookProcessed(tx, options.tables, input.eventRowId);
      return result;
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
  if (accepted.changed)
    yield* notifySubscriptionChange(
      { ...options, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
      prepared.customerId,
    );
  return accepted;
});
