import { DateTime, Effect, Equal, Option, Predicate } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  notifySubscriptionChange,
  type SubscriptionCallbacks,
  completeAssignmentLifecycle,
  completePurchase,
} from "synza/subscription";

import type { PriceTerms } from "#catalog/terms.ts";
import { readInvoiceRevision } from "#invoices/projection.ts";
import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { resourceId } from "#provider/resources.ts";
import { stripeDestination } from "#provider/scope.ts";
import { acceptPaid } from "#subscriptions/acceptPaid.ts";
import {
  readCurrentSubscriptionItem,
  readSubscriptionObservation,
  readPriceTaxTreatment,
  verifyAppliedSubscriptionTerms,
  scheduledPeriodEnd,
  matchesScheduledTargetPhase,
} from "#subscriptions/appliedTerms.ts";
import { acceptScheduledFuture } from "#subscriptions/changeFuture.ts";
import type { PurchaseExecutionConfig } from "#subscriptions/execute.ts";
import type { PaidPurchaseExecutionTables as PaidPurchaseTables } from "#subscriptions/execute.ts";
import {
  resolveAssignmentObservation,
  writeAssignmentObservation,
} from "#subscriptions/observations.ts";
import {
  acceptedCreators,
  readPurchaseOwnershipState,
  readAppliedItem,
  readIncomingPurchase,
  readAssignmentEvidenceFacts,
  subscriptionObservationFence,
} from "#subscriptions/purchase.ts";
import { readPreparedSource } from "#subscriptions/purchase.ts";
import { occupiedPlanVersions, isCapturedSchedule } from "#subscriptions/purchase.ts";
import { makePurchaseFacts } from "#subscriptions/purchase.ts";
import {
  checkOperationCorrelation,
  purchaseActionRequestId,
  retireAcceptedAction,
  verifiedPaidRequestCorrelation,
  readMappedAppliedTerms,
} from "#subscriptions/purchase.ts";
import { clearPurchaseAction, readPurchaseActionIdentity } from "#subscriptions/purchase.ts";
import { readSettlementInvoice, verifySubscriptionEvidence } from "#subscriptions/settlement.ts";
import { webhookStorageError } from "#webhooks/inbox.ts";
import { webhookCompletionError, type WebhookProcessingFailure } from "#webhooks/inbox.ts";
import { acceptWebhookClaim, type WebhookTables } from "#webhooks/inbox.ts";
import type { WebhookProcessingInput } from "#webhooks/input.ts";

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

// @lat: [[stripe#Operation identity and correlation]]
// A creation event can precede metadata. Its original request key, not a newest
// subscription lookup, binds that event to the captured operation.
const readBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  input: ScheduleInput,
) {
  const identity = input;
  const owned =
    input.operationId !== null
      ? yield* readPurchaseOwnershipState(tx, tables, { id: input.operationId })
      : undefined;
  const associated = owned?.association
    ? [owned.association]
    : yield* tx.all(
        tables.synza_stripe_customer.where({
          stripeCustomerId: identity.stripeCustomerId,
        }),
      );
  if (
    associated.length !== 1 ||
    !associated[0] ||
    associated[0].stripeCustomerId !== identity.stripeCustomerId
  )
    return yield* Effect.fail(unknownEvidence());
  const customerRows = yield* tx.all(
    tables.synza_customers.where({ id: associated[0].customerId }),
  );
  const customer = customerRows[0];
  if (customerRows.length !== 1 || !customer || customer.removalId !== null)
    return yield* Effect.fail(unknownEvidence());
  const ownership =
    owned ?? (yield* readPurchaseOwnershipState(tx, tables, { customerId: customer.id }));
  const operations = ownership.operations;
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ customerId: customer.id }));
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
  const target = assignments.find((row) => row.id === operation.resultAssignmentId);
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  const versionIds = [
    ...new Set([operation.planVersionId, ...(source ? [source.planVersionId] : [])]),
  ];
  const versions = yield* tx.all(tables.synza_products.where({ id: { in: versionIds } }));
  const targetVersions = versions.filter((row) => row.id === operation.planVersionId);
  const targetVersion = targetVersions[0];
  const sourceVersions = source ? versions.filter((row) => row.id === source.planVersionId) : [];
  const sourceOperations = acceptedCreators(ownership.sourceOwners, source?.id ?? "");
  const targetMappings = yield* tx.all(
    tables.synza_stripe_product.where({ planVersionId: operation.planVersionId }),
  );
  if (
    operation.sourceAssignmentId === operation.resultAssignmentId ||
    !["unresolved", "scheduled", "accepted"].includes(operation.outcome) ||
    targetVersions.length !== 1 ||
    sourceVersions.length !== 1 ||
    !targetVersion ||
    targetVersion.amountMinor === null ||
    !source ||
    (operation.outcome === "unresolved" && source.planVersionId === targetVersion.id) ||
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
  const observation = yield* Effect.try({
    try: () =>
      resolveAssignmentObservation(
        {
          customerId: customer.id,
          assignmentId: source.id,
          planVersionId: source.planVersionId,
          subscriptionId: operation.sourceSubscriptionId!,
        },
        {
          assignment: source,
          owners: sourceOperations,
        },
      ),
    catch: unknownEvidence,
  });
  const completed =
    operation.outcome === "accepted" ||
    (operation.outcome === "scheduled" && source.acceptedFuturePurchaseId !== operation.id) ||
    (target !== undefined && target.endedAt !== null && target.effectiveAt === null);
  if (!completed && !isCapturedSchedule(operation, sourceVersions[0]!, targetVersion))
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
    if (!update && (create || !operation.scheduleUpdated)) {
      if (!create) return yield* Effect.fail(unknownEvidence());
      return { kind: "creation" as const, create };
    }
    const source = update
      ? yield* Effect.try({
          try: () => readPreparedSource(operation, true),
          catch: unknownEvidence,
        })
      : {
          boundary: (operation.preparedSourcePeriodEndsAt?.getTime() ?? NaN) / 1000,
          periodStartsAt: (operation.preparedSourcePeriodStartsAt?.getTime() ?? NaN) / 1000,
        };
    const expectedEnd = targetVersion.billingInterval
      ? scheduledPeriodEnd(source.boundary, targetVersion.billingInterval)
      : undefined;
    if (
      expectedEnd === undefined ||
      !Number.isFinite(source.periodStartsAt) ||
      !targetVersion.billingInterval ||
      (operation.scheduledFor !== null &&
        operation.scheduledFor.getTime() !== source.boundary * 1000)
    )
      return yield* Effect.fail(unknownEvidence());
    return {
      kind: "configured" as const,
      create,
      update,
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
    targetVersion,
    targetMapping: targetMappings[0],
    observation,
    // @lat: [[stripeExecution#Completion and recovery]]
    // Fence the consumed binding and action, not unrelated Customer profile data.
    // Core acceptance owns current source/successor eligibility.
    snapshot: {
      operation: {
        id: operation.id,
        stripeId: operation.stripeId,
        customerId: operation.customerId,
        planVersionId: operation.planVersionId,
        replacementTiming: operation.replacementTiming,
        outcome: operation.outcome,
        terminalReason: operation.terminalReason,
        resultAssignmentId: operation.resultAssignmentId,
        scheduledFor: operation.scheduledFor,
        sourceAssignmentId: operation.sourceAssignmentId,
        sourceSubscriptionId: operation.sourceSubscriptionId,
        subscriptionId: operation.subscriptionId,
        accountId: operation.accountId,
        livemode: operation.livemode,
        originalScheduleId: operation.originalScheduleId,
        scheduleCreated: operation.scheduleCreated,
        scheduleUpdated: operation.scheduleUpdated,
        sourceCancellationConfirmed: operation.sourceCancellationConfirmed,
        upgradeInvoiceId: operation.upgradeInvoiceId,
        preparedSourceInvoiceId: operation.preparedSourceInvoiceId,
        preparedSourcePeriodStartsAt: operation.preparedSourcePeriodStartsAt,
        preparedSourcePeriodEndsAt: operation.preparedSourcePeriodEndsAt,
        observationRevision: operation.observationRevision,
        pendingKind: operation.pendingKind,
      },
      request,
      observation: observation.fact,
      target: target && {
        id: target.id,
        planVersionId: target.planVersionId,
        sourceAssignmentId: target.sourceAssignmentId,
        effectiveAt: target.effectiveAt,
        endedAt: target.endedAt,
      },
      source: {
        id: source.id,
        planVersionId: source.planVersionId,
        endedAt: source.endedAt,
        acceptedFuturePurchaseId: source.acceptedFuturePurchaseId,
      },
      sourceOwner: {
        id: sourceOperations[0]!.id,
        stripeId: sourceOperations[0]!.stripeId,
        observationRevision: sourceOperations[0]!.observationRevision,
      },
      sourceTerms,
      targetVersion: {
        id: targetVersion.id,
        planId: targetVersion.planId,
        groupId: targetVersion.groupId,
        amountMinor: targetVersion.amountMinor,
        currency: targetVersion.currency,
        billingInterval: targetVersion.billingInterval,
      },
      sourceVersion: {
        id: sourceVersions[0]!.id,
        planId: sourceVersions[0]!.planId,
        groupId: sourceVersions[0]!.groupId,
        amountMinor: sourceVersions[0]!.amountMinor,
        currency: sourceVersions[0]!.currency,
        billingInterval: sourceVersions[0]!.billingInterval,
      },
      sourceMapping: {
        stripeProductId: sourceMapping.stripeProductId,
        stripePriceId: sourceMapping.stripePriceId,
        publicationScope: sourceMapping.publicationScope,
        mappingVerifiedAt: sourceMapping.mappingVerifiedAt,
      },
      targetPriceId,
      customer: { id: customer.id, customerId: customer.customerId, removalId: customer.removalId },
      association: {
        id: associated[0].id,
        customerId: associated[0].customerId,
        stripeCustomerId: associated[0].stripeCustomerId,
        accountId: associated[0].accountId,
        livemode: associated[0].livemode,
      },
    },
  };
});

type Binding = Effect.Success<ReturnType<typeof readBinding>>;
type Configured = Extract<Binding["captured"], { kind: "configured" }>;

const matchesConfigured = (schedule: Stripe.SubscriptionSchedule, captured: Configured) =>
  schedule.end_behavior === "release" &&
  schedule.phases.length === 2 &&
  schedule.phases[0]!.start_date <= captured.sourceStartsAt &&
  schedule.phases[0]!.end_date === captured.boundary &&
  schedule.phases[0]!.items.length === 1 &&
  resourceId(schedule.phases[0]!.items[0]?.price) === captured.sourcePriceId &&
  schedule.phases[0]!.items[0]?.quantity === 1 &&
  matchesScheduledTargetPhase(
    schedule.phases[1],
    captured.boundary,
    captured.expectedEnd,
    captured.targetPriceId,
  );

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
    binding.operation.outcome === "scheduled" &&
    target === undefined &&
    binding.source.acceptedFuturePurchaseId === binding.operation.id &&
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
  const schedule = yield* readStripe(() =>
    stripe.subscriptionSchedules.retrieve(event.scheduleId, {}, stripeRequestOptions),
  );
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
  const pending = captured.kind === "creation" ? captured.create : captured.update;
  if (pending && pending.observedResourceId === undefined) {
    const original = yield* readStripe(() =>
      stripe.events.retrieve(event.eventId, {}, stripeRequestOptions),
    );
    if (
      original.id !== event.eventId ||
      original.livemode !== event.livemode ||
      original.request?.idempotency_key !== pending.requestId ||
      !original.type.startsWith("subscription_schedule.")
    )
      return yield* Effect.fail(unknownEvidence());
    const snapshot = original.data.object as Stripe.SubscriptionSchedule;
    if (
      snapshot.id !== event.scheduleId ||
      snapshot.livemode !== event.livemode ||
      resourceId(snapshot.customer) !== event.stripeCustomerId ||
      resourceId(snapshot.subscription) !== binding.operation.sourceSubscriptionId ||
      (captured.kind === "configured"
        ? !matchesConfigured(snapshot, captured)
        : original.type !== "subscription_schedule.created" ||
          snapshot.phases.length !== 1 ||
          snapshot.phases[0]?.items.length !== 1 ||
          resourceId(snapshot.phases[0]?.items[0]?.price) !== binding.sourcePriceId ||
          snapshot.phases[0]?.items[0]?.quantity !== 1)
    )
      return yield* Effect.fail(unknownEvidence());
  }
  if (
    captured.update &&
    captured.update.observedResourceId === undefined &&
    event.requestKey !== captured.update.requestId
  )
    return yield* Effect.fail(unknownEvidence());
  if (captured.kind === "configured") {
    const matches = yield* Effect.try({
      try: () => matchesConfigured(schedule, captured),
      catch: unknownEvidence,
    });
    if (
      !matches ||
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
    const matches = yield* Effect.try({
      try: () =>
        event.type === "subscription_schedule.created" &&
        event.requestKey === captured.create.requestId &&
        schedule.status === "active" &&
        resourceId(schedule.subscription) === binding.operation.sourceSubscriptionId &&
        schedule.phases.length === 1 &&
        schedule.phases[0]?.items.length === 1 &&
        resourceId(schedule.phases[0].items[0]?.price) === binding.sourcePriceId &&
        schedule.phases[0].items[0]?.quantity === 1,
      catch: unknownEvidence,
    });
    if (!matches) return yield* Effect.fail(unknownEvidence());
  } else return yield* Effect.fail(unknownEvidence());
  if (
    captured.kind === "configured" &&
    binding.operation.outcome === "unresolved" &&
    schedule.status === "active" &&
    verifiedAt.getTime() >= captured.boundary * 1000
  ) {
    // Original execution can be old. Overdue confirmation also needs the
    // currently applied target; it still grants no payment or access claim.
    const { subscription, items } = yield* readSubscriptionObservation(
      stripe,
      binding.operation.sourceSubscriptionId!,
    );
    const target = binding.targetVersion;
    const productId = binding.targetMapping?.stripeProductId;
    if (
      !target.currency ||
      !target.billingInterval ||
      !target.taxTreatment ||
      target.amountMinor === null ||
      !productId ||
      items.length !== 1 ||
      items[0]?.id !== binding.sourceTerms.subscriptionItemId ||
      items[0].current_period_start < captured.boundary
    )
      return yield* Effect.fail(unknownEvidence());
    const taxTreatment = yield* readPriceTaxTreatment(stripe, items[0].price, target.currency);
    const applied = yield* Effect.try({
      try: () =>
        verifyAppliedSubscriptionTerms({
          subscription,
          items,
          taxTreatment,
          subscriptionId: binding.operation.sourceSubscriptionId!,
          subscriptionItemId: binding.sourceTerms.subscriptionItemId,
          stripeCustomerId: event.stripeCustomerId,
          livemode: event.livemode,
          operationId: binding.operation.id,
          planVersionId: target.id,
          priceId: captured.targetPriceId,
          terms: {
            productId,
            amountMinor: target.amountMinor!,
            currency: target.currency!,
            interval: target.billingInterval!,
            taxTreatment: target.taxTreatment!,
          },
          billingCycleAnchor: subscription.billing_cycle_anchor,
          boundSchedule: { scheduleId: schedule.id },
          now: verifiedAt,
        }),
      catch: unknownEvidence,
    });
    if (!applied || subscription.status !== "active") return yield* Effect.fail(unknownEvidence());
  }
  let sourceTermination: {
    readonly subscription: Stripe.Subscription;
    readonly endedAt: number;
  } | null = null;
  let retireTarget = false;
  if (captured.kind === "configured" && isTerminal(schedule)) {
    if (
      schedule.status === "canceled" &&
      !(binding.target?.effectiveAt != null && binding.source.endedAt !== null)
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
    retireTarget = canRetireTarget(
      binding,
      schedule,
      sourceTermination?.endedAt ?? null,
      verifiedAt,
    );
    if (retireTarget) {
      if (sourceTermination === null)
        yield* readSourceSubscription(stripe, binding, event, "active", verifiedAt);
    }
  }
  return { schedule, verifiedAt, sourceTermination, retireTarget };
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
  if (target && (target.effectiveAt !== null || target.endedAt !== null))
    return { confirmedRequest, sourceTermination, targetClosure: "unchanged" };
  if (facts.retireTarget) return { confirmedRequest, sourceTermination, targetClosure: "retire" };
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
  if (
    current.operation.outcome === "unresolved" &&
    current.captured.kind === "configured" &&
    schedule.status === "active" &&
    (confirmedRequest?.step === "updateSchedule" || current.operation.scheduleUpdated)
  ) {
    const completion = yield* acceptScheduledFuture(tx, tables, current.operation.id, {
      scheduleId: schedule.id,
      boundary: current.captured.boundary,
      verifiedAt,
      request: confirmedRequest?.step === "updateSchedule" ? confirmedRequest : undefined,
    });
    yield* writeAssignmentObservation(tx, tables, current.observation, {
      subscriptionScheduleId: schedule.id,
    });
    return { changed: completion.changed };
  }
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
      ...(confirmedRequest ? clearPurchaseAction : retireAcceptedAction(correlatedOperation)),
    });
  }
  let coreChanged = false;
  if (targetClosure === "retire") {
    if (current.target || current.source.acceptedFuturePurchaseId !== current.operation.id)
      return yield* Effect.fail(unknownEvidence());
    const completion = yield* completeAssignmentLifecycle(tx, tables, current.source.id, {
      now,
      providerFacts: makePurchaseFacts(tables),
      occupiedPlanVersions: (tx, customerId) => occupiedPlanVersions(tx, tables, customerId),
      evidence: {
        kind: "scheduleClosed",
        customerRowId: current.customer.id,
        planVersionId: current.source.planVersionId,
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
      providerFacts: makePurchaseFacts(tables),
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
    yield* writeAssignmentObservation(tx, tables, current.observation, {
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
    });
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
  const binding = yield* transaction((tx) => readBinding(tx, options.tables, event));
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
  event: ScheduleInput,
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const prepared = yield* prepareScheduleReconciliation(options, event);
  const accepted = yield* billingTransaction(options.db, (tx) =>
    acceptWebhookClaim(tx, options.tables, input, event, prepared.accept),
  ).pipe(
    Effect.map(Option.getOrElse(() => ({ changed: false }))),
    Effect.mapError(webhookCompletionError),
  );
  if (accepted.changed)
    yield* notifySubscriptionChange(
      { ...options, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
      prepared.customerId,
    );
  return accepted;
});

type ActivationIdentity = {
  readonly subscriptionId: string;
  readonly stripeCustomerId: string;
  readonly planVersionId: string;
  readonly accountId: string;
  readonly livemode: boolean;
};

const activationConflict = () =>
  new SynzaError({
    code: "CONFLICT",
    message: "The original subscription reconciliation is no longer eligible.",
  });

const captureScheduledActivation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  operationId: string,
  expected: ActivationIdentity,
) {
  const facts = yield* readAssignmentEvidenceFacts(
    tx,
    tables,
    yield* readIncomingPurchase(tx, tables, operationId),
  );
  const operation = facts.original;
  const assignment = facts.assignments.find((row) => row.id === operation.resultAssignmentId);
  const source = facts.assignments.find((row) => row.id === operation.sourceAssignmentId);
  const target = facts.versions.find((row) => row.id === operation.planVersionId);
  const sourceVersion = facts.versions.find((row) => row.id === source?.planVersionId);
  const sourceMappings = facts.mappings.filter((row) => row.planVersionId === sourceVersion?.id);
  const sourceMapping = sourceMappings[0];
  const subscriptionId = operation.sourceSubscriptionId;
  if (
    !source ||
    !target ||
    !sourceVersion ||
    !subscriptionId ||
    !facts.association?.stripeCustomerId ||
    sourceMappings.length !== 1 ||
    !sourceMapping?.publicationScope ||
    (assignment !== undefined &&
      (assignment.planVersionId !== target.id || assignment.sourceAssignmentId !== source.id)) ||
    !operation.scheduledFor ||
    !Number.isFinite(operation.scheduledFor.getTime()) ||
    subscriptionId !== expected.subscriptionId ||
    facts.association.stripeCustomerId !== expected.stripeCustomerId ||
    target.id !== expected.planVersionId ||
    sourceMapping.publicationScope !== `${expected.accountId}:${expected.livemode}` ||
    operation.accountId !== expected.accountId ||
    operation.livemode !== expected.livemode ||
    (target.amountMinor === null
      ? !operation.sourceCancellationConfirmed
      : !operation.originalScheduleId || !operation.scheduleUpdated)
  )
    return yield* Effect.fail(unknownEvidence());
  const identity = {
    operationId: operation.id,
    stripeId: operation.stripeId,
    customerId: operation.customerId,
    sourceAssignmentId: source.id,
    sourcePlanVersionId: source.planVersionId,
    planVersionId: target.id,
    subscriptionId,
    stripeCustomerId: facts.association.stripeCustomerId,
    scope: sourceMapping.publicationScope,
    originalScheduleId: operation.originalScheduleId,
    sourceCancellationConfirmed: operation.sourceCancellationConfirmed,
    scheduledFor: operation.scheduledFor,
  };
  const base = {
    identity,
    operation,
    assignment,
    source,
    target,
    subscriptionId,
    stripeCustomerId: facts.association.stripeCustomerId,
    scope: sourceMapping.publicationScope,
  };
  // Accepted replay retains native identity. It does not need retired action
  // inputs, source eligibility, or another provider observation.
  if (operation.outcome === "accepted")
    return {
      ...base,
      sourceTerms: null,
      sourcePriceTerms: null,
      targetMapping: undefined,
      observation: undefined,
      snapshot: undefined,
    };
  if (
    operation.outcome !== "scheduled" ||
    source.acceptedFuturePurchaseId !== operation.id ||
    assignment !== undefined ||
    facts.customer.removalId !== null ||
    sourceVersion.amountMinor === null ||
    (source.endedAt !== null &&
      (target.amountMinor !== null ||
        source.endedAt.getTime() !== operation.scheduledFor.getTime()))
  )
    return yield* Effect.fail(activationConflict());
  if (target.amountMinor !== null && !isCapturedSchedule(operation, sourceVersion, target))
    return yield* Effect.fail(unknownEvidence());
  if (
    !sourceMapping.mappingVerifiedAt ||
    !sourceMapping.stripePriceId ||
    !sourceMapping.stripeProductId ||
    !sourceVersion.currency ||
    !sourceVersion.billingInterval ||
    !sourceVersion.taxTreatment
  )
    return yield* Effect.fail(unknownEvidence());
  const owners = acceptedCreators(facts.sourceOwners, source.id);
  const owner = owners[0];
  if (
    !owner ||
    owners.length !== 1 ||
    owner.planVersionId !== source.planVersionId ||
    owner.subscriptionId !== subscriptionId ||
    sourceMapping.publicationScope !== `${owner.accountId}:${owner.livemode}`
  )
    return yield* Effect.fail(unknownEvidence());
  const applied = yield* Effect.try({
    try: () => readAppliedItem(owner, true),
    catch: unknownEvidence,
  });
  const sourceTerms = { ...applied, priceId: sourceMapping.stripePriceId };
  const sourcePriceTerms: PriceTerms = {
    productId: sourceMapping.stripeProductId,
    amountMinor: sourceVersion.amountMinor,
    currency: sourceVersion.currency,
    interval: sourceVersion.billingInterval,
    taxTreatment: sourceVersion.taxTreatment,
  };
  const targetMappings =
    target.amountMinor === null
      ? []
      : facts.mappings.filter((row) => row.planVersionId === target.id);
  const targetMapping = targetMappings[0];
  if (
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
  const observedAssignment = source;
  const observation = yield* Effect.try({
    try: () =>
      resolveAssignmentObservation(
        {
          customerId: operation.customerId,
          assignmentId: observedAssignment.id,
          planVersionId: observedAssignment.planVersionId,
          subscriptionId,
        },
        {
          assignment: observedAssignment,
          owners: facts.sourceOwners,
        },
      ),
    catch: unknownEvidence,
  });
  return {
    ...base,
    sourceTerms,
    sourcePriceTerms,
    targetMapping,
    observation,
    snapshot: {
      operation: subscriptionObservationFence(operation),
      sourceTerms,
      sourcePriceTerms,
      sourceEffectiveAt: source.effectiveAt,
      sourceEndedAt: source.endedAt,
      acceptedFuturePurchaseId: source.acceptedFuturePurchaseId,
      coverageStartsAt: source.coverageStartsAt,
      coverageEndsAt: source.coverageEndsAt,
      targetAmountMinor: target.amountMinor,
      targetCurrency: target.currency,
      targetInterval: target.billingInterval,
      targetTaxTreatment: target.taxTreatment,
      targetPriceId: targetMapping?.stripePriceId,
      targetProductId: targetMapping?.stripeProductId,
      observation: observation.fact,
    },
  };
});

// @lat: [[subscriptions#Scheduled activation]], [[stripe#Payment coverage evidence]]
// This operation verifies the retained target and accepts prospective activation.
// Schedule lifecycle observations above never establish target payment.
export const prepareScheduledActivation = Effect.fnUntraced(function* (
  options: ScheduleReconciliationOptions,
  operationId: string,
  expected: ActivationIdentity,
  intendedInvoiceId?: string,
) {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(publicBillingError));
  const readLocal = (tx: JazzTransaction) =>
    captureScheduledActivation(tx, options.tables, operationId, expected);
  const captured = yield* transaction(readLocal);
  const acceptCurrent = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const current = yield* readLocal(tx);
    if (
      !Equal.equals(current.identity, captured.identity) ||
      (current.operation.outcome !== "accepted" &&
        !Equal.equals(current.snapshot, captured.snapshot))
    )
      return yield* Effect.fail(activationConflict());
    return current;
  });
  if (captured.operation.outcome === "accepted")
    return {
      invoiceObservation: { kind: "unobserved" as const },
      accept: Effect.fnUntraced(function* (tx: JazzTransaction) {
        yield* acceptCurrent(tx);
        return { changed: false, invoiceProjectionWritten: false };
      }),
    };
  if (!captured.sourceTerms || !captured.sourcePriceTerms)
    return yield* Effect.fail(unknownEvidence());
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(unknownEvidence),
  );
  if (
    destination.scope !== captured.scope ||
    captured.operation.accountId !== destination.accountId ||
    captured.operation.livemode !== destination.livemode
  )
    return yield* Effect.fail(unknownEvidence());
  const verifiedAt = yield* DateTime.nowAsDate;
  const { subscription, items } = yield* readSubscriptionObservation(
    stripe,
    captured.subscriptionId,
  );
  if (
    subscription.id !== captured.subscriptionId ||
    resourceId(subscription.customer) !== captured.stripeCustomerId ||
    subscription.livemode !== destination.livemode ||
    subscription.collection_method !== "charge_automatically" ||
    subscription.pending_update !== null ||
    subscription.trial_start !== null ||
    subscription.trial_end !== null ||
    subscription.pause_collection !== null ||
    !Predicate.isObjectOrArray(subscription.metadata) ||
    typeof subscription.cancel_at_period_end !== "boolean" ||
    items.length !== 1 ||
    items[0]?.id !== captured.sourceTerms.subscriptionItemId
  )
    return yield* Effect.fail(unknownEvidence());
  const item = items[0]!;
  if (captured.operation.pendingKind !== null) return yield* Effect.fail(unknownEvidence());
  if (captured.target.amountMinor !== null) {
    const mapping = captured.targetMapping!;
    const { currency, billingInterval, taxTreatment } = captured.target;
    if (
      !currency ||
      !billingInterval ||
      !taxTreatment ||
      !mapping?.stripePriceId ||
      !mapping.stripeProductId ||
      !captured.operation.scheduleUpdated ||
      !captured.operation.originalScheduleId ||
      !captured.operation.scheduledFor ||
      item.current_period_start * 1000 < captured.operation.scheduledFor.getTime() ||
      verifiedAt < captured.operation.scheduledFor
    )
      return yield* Effect.fail(unknownEvidence());
    const terms: PriceTerms = {
      productId: mapping.stripeProductId,
      amountMinor: captured.target.amountMinor,
      currency,
      interval: billingInterval,
      taxTreatment,
    };
    const observedTaxTreatment = yield* readPriceTaxTreatment(stripe, item.price, currency);
    const applied = yield* Effect.try({
      try: () =>
        verifyAppliedSubscriptionTerms({
          subscription,
          items,
          taxTreatment: observedTaxTreatment,
          subscriptionId: captured.subscriptionId,
          subscriptionItemId: item.id,
          stripeCustomerId: captured.stripeCustomerId,
          livemode: destination.livemode,
          operationId,
          planVersionId: captured.target.id,
          priceId: mapping.stripePriceId!,
          terms,
          billingCycleAnchor: subscription.billing_cycle_anchor,
          now: verifiedAt,
          boundSchedule: { scheduleId: captured.operation.originalScheduleId! },
        }),
      catch: unknownEvidence,
    });
    const invoiceId = intendedInvoiceId ?? resourceId(subscription.latest_invoice);
    if (!applied || !invoiceId) return yield* Effect.fail(unknownEvidence());
    const invoiceRevision = yield* transaction((tx) =>
      readInvoiceRevision(tx, options.tables, invoiceId, destination),
    );
    const { invoice, lines } = yield* readSettlementInvoice(stripe, invoiceId);
    const payment = yield* Effect.try({
      try: () =>
        verifySubscriptionEvidence({
          subscription,
          items,
          price: item.price,
          taxTreatment: observedTaxTreatment,
          invoice,
          lines,
          invoiceRevision,
          operationId,
          planVersionId: captured.target.id,
          stripeCustomerId: captured.stripeCustomerId,
          priceId: mapping.stripePriceId!,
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
            boundScheduleId: captured.operation.originalScheduleId!,
          },
        }),
      catch: unknownEvidence,
    });
    if (!payment || payment.status !== "active") return yield* Effect.fail(unknownEvidence());
    return {
      invoiceObservation: { kind: "verified" as const },
      accept: Effect.fnUntraced(function* (tx: JazzTransaction) {
        const current = yield* acceptCurrent(tx);
        if (current.operation.outcome === "accepted")
          return { changed: false, invoiceProjectionWritten: false };
        const result = yield* acceptPaid(
          tx,
          options.tables,
          current.operation,
          { ...payment, appliedTerms: applied.appliedTerms },
          destination,
          {
            kind: "scheduled",
            subscriptionId: current.subscriptionId,
          },
        );
        return {
          changed: result.changed,
          invoiceProjectionWritten: result.invoiceProjectionWritten,
        };
      }),
    };
  }
  const sourcePriceTerms = captured.sourcePriceTerms;
  const sourceTerms = captured.sourceTerms;
  const taxTreatment = yield* readPriceTaxTreatment(stripe, item.price, sourcePriceTerms.currency);
  yield* Effect.try({
    try: () =>
      readCurrentSubscriptionItem(
        subscription,
        items,
        sourceTerms.priceId,
        sourcePriceTerms,
        taxTreatment,
      ),
    catch: unknownEvidence,
  });
  const boundary = captured.operation.scheduledFor!.getTime();
  if (
    verifiedAt.getTime() < boundary ||
    subscription.currency !== sourcePriceTerms.currency ||
    !captured.operation.sourceCancellationConfirmed ||
    resourceId(subscription.schedule) != null ||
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
  return {
    invoiceObservation: { kind: "unobserved" as const },
    accept: Effect.fnUntraced(function* (tx: JazzTransaction) {
      const current = yield* acceptCurrent(tx);
      if (current.operation.outcome === "accepted")
        return { changed: false, invoiceProjectionWritten: false };
      const now = yield* DateTime.nowAsDate;
      const completion = yield* completePurchase(tx, options.tables, current.operation.id, {
        now,
        providerFacts: makePurchaseFacts(options.tables),
        evidence: {
          kind: "scheduledService",
          customerRowId: current.operation.customerId,
          planVersionId: current.target.id,
          sourceAssignmentId: current.operation.sourceAssignmentId,
          verifiedAt,
          coverage: null,
          sourceCancellation: {
            assignmentId: current.source.id,
            endsAt: new Date(boundary),
            verifiedAt,
          },
        },
      });
      yield* tx.update(
        options.tables.synza_stripe_subscription,
        current.operation.stripeId,
        retireAcceptedAction({ ...current.operation, outcome: "accepted" }),
      );
      if (current.observation)
        yield* writeAssignmentObservation(tx, options.tables, current.observation, {
          status: subscription.status,
          cancelAtPeriodEnd: subscription.cancel_at_period_end,
          itemPeriods: [
            {
              subscriptionItemId: item.id,
              periodStartAt: new Date(item.current_period_start * 1000).toISOString(),
              periodEndAt: new Date(item.current_period_end * 1000).toISOString(),
            },
          ],
        });
      return { changed: completion.changed, invoiceProjectionWritten: false };
    }),
  };
});
