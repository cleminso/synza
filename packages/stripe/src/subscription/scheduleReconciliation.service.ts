import { DateTime, Effect, Equal, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  retireScheduledAssignment,
  terminateAssignment,
  type SubscriptionTables,
} from "synza/subscription";

import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeDestination } from "#internal/stripeDestination.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { resourceId } from "#internal/stripeResource.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";
import { webhookStorageError } from "#webhook/webhook.storage.ts";

import {
  checkOperationCorrelation,
  retireAcceptedAction,
  verifiedPaidRequestCorrelation,
} from "./acceptedRequestEvidence.ts";
import {
  acceptAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
} from "./observation.storage.ts";
import type { PaidPurchaseTables } from "./paidPurchase.storage.ts";
import {
  transitionOperationMetadataKey,
  transitionRequestMetadataKey,
  transitionVersionMetadataKey,
} from "./paidTransition.storage.ts";
import { readPurchaseRequest } from "./purchase.storage.ts";
import {
  clearPurchaseAction,
  type PurchaseRequest as RequestStep,
} from "./purchaseAction.model.ts";
import type { PurchaseExecutionConfig } from "./purchaseExecution.model.ts";
import { readAppliedTerms } from "./subscriptionFacts.ts";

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
const metadataSchema = Schema.Record(Schema.String, Schema.String);
const frozenPhasesSchema = Schema.Struct({
  end_behavior: Schema.Literal("release"),
  proration_behavior: Schema.Literal("none"),
  metadata: metadataSchema,
  phases: Schema.Array(
    Schema.Struct({
      start_date: Schema.Int,
      end_date: Schema.optionalKey(Schema.Int),
      duration: Schema.optionalKey(
        Schema.Struct({
          interval: Schema.Literals(["month", "year"]),
          interval_count: Schema.Literal(1),
        }),
      ),
      metadata: metadataSchema,
      items: Schema.Array(Schema.Struct({ price: Schema.String, quantity: Schema.Literal(1) })),
      proration_behavior: Schema.Literal("none"),
      billing_cycle_anchor: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});

const observedMetadata = (value: Record<string, string> | null | undefined) => ({
  operationId: value?.[transitionOperationMetadataKey] ?? null,
  planVersionId: value?.[transitionVersionMetadataKey] ?? null,
  requestId: value?.[transitionRequestMetadataKey] ?? null,
});
type ScheduleTerms = ReturnType<typeof observedTerms>;
const sameMetadata = (left: ScheduleTerms["metadata"], right: ScheduleTerms["metadata"]) =>
  left.operationId === right.operationId &&
  left.planVersionId === right.planVersionId &&
  left.requestId === right.requestId;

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
  const operations = yield* tx.all(
    tables.synza_stripe_subscription.where({ customerId: customer.id }),
  );
  const candidatesByIdentity =
    input.operationId === null
      ? operations
      : operations.filter((operation) => operation.id === input.operationId);
  const decoded = yield* Effect.forEach(candidatesByIdentity, (operation) =>
    Effect.gen(function* () {
      const request = yield* readPurchaseRequest(tx, tables, operation);
      yield* checkOperationCorrelation(operation, request).pipe(Effect.mapError(unknownEvidence));
      return { operation, request };
    }),
  );
  const exactCreation =
    input.requestKey === null
      ? []
      : decoded.filter(
          ({ operation, request }) =>
            operation.scheduleCreateRequestId === input.requestKey ||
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
  if (request && !request.senderFinishedAt) return yield* Effect.fail(unknownEvidence());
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
  const sourceOperations = operations
    .filter(
      (row) =>
        row.resultAssignmentId === source?.id &&
        row.subscriptionId === operation.sourceSubscriptionId &&
        row.outcome === "accepted",
    )
    .sort((left, right) => left.id.localeCompare(right.id));
  const mappings = source
    ? yield* tx.all(tables.synza_stripe_product.where({ planVersionId: source.planVersionId }))
    : [];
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
    sourceOperations.length === 0 ||
    sourceOperations.some((row) => row.planVersionId !== source.planVersionId) ||
    !operation.sourceSubscriptionId ||
    (target &&
      (target.planVersionId !== targetVersion.id || target.sourceAssignmentId !== source.id)) ||
    (operation.resultAssignmentId !== null && !target) ||
    mappings.length !== 1 ||
    !mappings[0]?.stripePriceId ||
    mappings[0].publicationScope !== `${identity.accountId}:${identity.livemode}` ||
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
  const sourcePriceId = mappings[0].stripePriceId;
  const targetPriceId = targetMappings[0].stripePriceId;
  const completed =
    operation.outcome === "accepted" ||
    (target?.phase === "ended" && target.activationAcceptedAt === null);
  // @lat: [[subscriptions#Same-Plan resume]]
  // Resume retains the assignment, so several accepted operations can attest
  // its source terms. All linked evidence must agree.
  const applied = yield* Effect.forEach(sourceOperations, (row) =>
    Effect.try({ try: () => readAppliedTerms(row, true), catch: unknownEvidence }),
  );
  const sourceTerms = applied[0]!;
  if (
    applied.some(
      (terms) =>
        terms.priceId !== sourcePriceId ||
        terms.subscriptionItemId !== sourceTerms.subscriptionItemId,
    )
  )
    return yield* Effect.fail(unknownEvidence());
  if (request) {
    if (
      request.method !== "POST" ||
      request.accountId !== identity.accountId ||
      request.livemode !== identity.livemode ||
      request.apiVersion !== stripeRequestOptions.apiVersion ||
      !request.firstAttemptAt ||
      !request.parameters
    )
      return yield* Effect.fail(unknownEvidence());
  }
  const create = request?.step === "createSchedule" ? request : undefined;
  const update = request?.step === "updateSchedule" ? request : undefined;
  if (
    (create &&
      create.parameters !== undefined &&
      (create.parameters?.from_subscription !== operation.sourceSubscriptionId ||
        Object.keys(create.parameters).length !== 1 ||
        (create.observedResourceId !== undefined &&
          create.observedResourceId !== input.scheduleId))) ||
    (input.operationId === null &&
      operation.originalScheduleId !== input.scheduleId &&
      create?.observedResourceId !== input.scheduleId &&
      (input.requestKey === null ||
        (operation.scheduleCreateRequestId !== input.requestKey &&
          create?.requestId !== input.requestKey))) ||
    (update &&
      update.parameters !== undefined &&
      (update.targetResourceId !== input.scheduleId ||
        update.route !== `/v1/subscription_schedules/${input.scheduleId}` ||
        (update.observedResourceId !== undefined &&
          update.observedResourceId !== input.scheduleId)))
  )
    return yield* Effect.fail(unknownEvidence());
  const capture = Effect.gen(function* () {
    if (completed) {
      if (
        operation.originalScheduleId !== input.scheduleId ||
        !operation.scheduleUpdateRequestId ||
        (input.metadataRequestId !== null &&
          input.metadataRequestId !== operation.scheduleUpdateRequestId) ||
        (input.type === "subscription_schedule.created" &&
          (!operation.scheduleCreateRequestId ||
            input.requestKey !== operation.scheduleCreateRequestId))
      )
        return yield* Effect.fail(unknownEvidence());
      return { kind: "completed" as const, create, update };
    }
    if (!update) {
      if (!create && operation.scheduleUpdateRequestId) {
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
            requestId: operation.scheduleUpdateRequestId,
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
    const frozen = yield* Schema.decodeUnknownEffect(frozenPhasesSchema)(update.parameters).pipe(
      Effect.mapError(unknownEvidence),
    );
    const sourcePhase = frozen.phases[0];
    const targetPhase = frozen.phases[1];
    const start = targetPhase ? DateTime.make(targetPhase.start_date * 1000) : Option.none();
    const metadata = {
      operationId: operation.id,
      planVersionId: operation.planVersionId,
      requestId: update.requestId,
    };
    if (
      frozen.phases.length !== 2 ||
      !sourcePhase ||
      !targetPhase ||
      Option.isNone(start) ||
      sourcePhase.start_date >= targetPhase.start_date ||
      sourcePhase.end_date !== targetPhase.start_date ||
      sourcePhase.items.length !== 1 ||
      sourcePhase.items[0]?.price !== sourcePriceId ||
      targetPhase.items.length !== 1 ||
      targetPhase.items[0]?.price !== targetPriceId ||
      !targetPhase.duration ||
      targetPhase.duration.interval !== targetVersion.billingInterval ||
      targetPhase.billing_cycle_anchor !== "phase_start" ||
      !sameMetadata(observedMetadata(frozen.metadata), metadata) ||
      !sameMetadata(observedMetadata(targetPhase.metadata), metadata) ||
      (target && target.scheduledFor?.getTime() !== targetPhase.start_date * 1000)
    )
      return yield* Effect.fail(unknownEvidence());
    const expectedEnd =
      DateTime.toEpochMillis(
        DateTime.add(
          start.value,
          targetPhase.duration.interval === "month" ? { months: 1 } : { years: 1 },
        ),
      ) / 1000;
    return {
      kind: "configured" as const,
      create,
      update,
      metadata,
      expectedEnd,
      boundary: targetPhase.start_date,
      sourceStartsAt: sourcePhase.start_date,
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
      mappings,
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
    target?.phase === "scheduled" &&
    target.activationAcceptedAt === null &&
    target.activationSequence === null &&
    target.effectiveAt === null &&
    target.endedAt === null &&
    target.endSequence === null &&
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
      (binding.request.outcome === "verifiedResult" &&
        !!binding.request.senderFinishedAt &&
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
  readSuccessor: (input: ScheduleInput) => Effect.Effect<Binding, SynzaError>,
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
  let superseding:
    | { readonly input: ScheduleInput; readonly snapshot: Binding["snapshot"] }
    | undefined;
  const superseded =
    binding.target?.phase === "ended" &&
    terms.metadata.operationId !== null &&
    terms.metadata.operationId !== binding.operation.id;
  let providerBinding = binding;
  if (superseded) {
    // A delayed receipt can describe a retired operation while the same remote
    // schedule now holds a different, exactly captured Synza target.
    if (
      binding.target?.phase !== "ended" ||
      captured.kind !== "configured" ||
      (binding.request && binding.request.outcome !== "verifiedResult")
    )
      return yield* Effect.fail(unknownEvidence());
    const supersedingInput: ScheduleInput = {
      ...event,
      requestKey: null,
      operationId: terms.metadata.operationId,
      planVersionId: terms.metadata.planVersionId,
      metadataRequestId: terms.metadata.requestId,
      subscriptionId: resourceId(schedule.subscription) ?? null,
      releasedSubscriptionId: resourceId(schedule.released_subscription) ?? null,
    };
    providerBinding = yield* readSuccessor(supersedingInput);
    superseding = { input: supersedingInput, snapshot: providerBinding.snapshot };
    if (schedule.status !== "active" || providerBinding.captured.kind !== "configured")
      return yield* Effect.fail(unknownEvidence());
  }
  if (providerBinding.captured.kind === "configured") {
    if (
      !matchesConfigured(terms, providerBinding.captured) ||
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
      !superseded &&
      captured.kind === "configured" &&
      event.type === "subscription_schedule.created" &&
      event.requestKey !== (binding.operation.scheduleCreateRequestId ?? captured.create?.requestId)
    )
      return yield* Effect.fail(unknownEvidence());
  } else if (providerBinding.captured.kind === "creation") {
    // Only the from_subscription creation is supported before configuration.
    // No target metadata is required at that provider step.
    if (
      event.type !== "subscription_schedule.created" ||
      event.requestKey !== providerBinding.captured.create.requestId ||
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
  let noNewInvoices = false;
  if (!superseded && captured.kind === "configured" && isTerminal(schedule)) {
    if (!binding.target) return yield* Effect.fail(unknownEvidence());
    if (
      schedule.status === "canceled" &&
      !(binding.target.activationAcceptedAt !== null && binding.source.phase === "ended")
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
      noNewInvoices = yield* readStripe(async () => {
        const firstAttempt = binding.operation.recordedAt.getTime() / 1000;
        for await (const _invoice of stripe.invoices.list(
          {
            customer: event.stripeCustomerId,
            subscription: binding.operation.sourceSubscriptionId!,
            created: { gte: Math.floor(firstAttempt) },
            limit: 100,
          },
          stripeRequestOptions,
        ))
          return false;
        return true;
      }).pipe(
        Effect.catch((error) =>
          sourceTermination === null ? Effect.fail(error) : Effect.succeed(false),
        ),
      );
    }
  }
  return { schedule, verifiedAt, superseding, sourceTermination, noNewInvoices };
});

type ProviderFacts = Effect.Success<ReturnType<typeof readProviderFacts>>;
type Decision = {
  readonly confirmedRequest: RequestStep | undefined;
  readonly sourceTermination: ProviderFacts["sourceTermination"];
  readonly targetClosure: "unchanged" | "retire" | "unverified";
};
function decideSchedule(binding: Binding, facts: ProviderFacts): Decision | null {
  const { captured, target } = binding;
  if (captured.kind === "completed") return null;
  const { schedule, sourceTermination } = facts;
  if (facts.superseding)
    return { confirmedRequest: undefined, sourceTermination: null, targetClosure: "unchanged" };
  const confirmedRequest = captured.kind === "creation" ? captured.create : captured.update;
  if (captured.kind === "creation" || !isTerminal(schedule)) {
    if (schedule.status !== "active" && schedule.status !== "not_started") return null;
    return { confirmedRequest, sourceTermination: null, targetClosure: "unchanged" };
  }
  if (!target) return null;
  if (target.activationAcceptedAt !== null || target.phase === "ended")
    return { confirmedRequest, sourceTermination, targetClosure: "unchanged" };
  if (
    facts.noNewInvoices &&
    canRetireTarget(binding, schedule, sourceTermination?.endedAt ?? null, facts.verifiedAt)
  )
    return { confirmedRequest, sourceTermination, targetClosure: "retire" };
  // Uncertain payment preserves target intent, not a separately verified source.
  return sourceTermination === null
    ? null
    : {
        confirmedRequest,
        sourceTermination,
        targetClosure: target.phase === "scheduled" ? "unverified" : "unchanged",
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
  const { schedule, verifiedAt, superseding } = facts;
  const { confirmedRequest, sourceTermination, targetClosure } = decision;
  const current = yield* readBinding(tx, tables, event);
  if (!Equal.equals(current.snapshot, binding.snapshot))
    return yield* Effect.fail(unknownEvidence());
  if (superseding) {
    const successor = yield* readBinding(tx, tables, superseding.input);
    if (!Equal.equals(successor.snapshot, superseding.snapshot))
      return yield* Effect.fail(unknownEvidence());
  }
  const now = yield* DateTime.nowAsDate;
  if (targetClosure === "retire") {
    // Source termination and target retirement are separate local changes.
    if (current.target?.phase !== "scheduled" || current.target.activationAcceptedAt !== null)
      return yield* Effect.fail(unknownEvidence());
    yield* retireScheduledAssignment(tx, tables, {
      customerRowId: current.customer.id,
      assignmentId: current.target.id,
      now,
    });
  }
  let sourceChanged = false;
  if (sourceTermination !== null) {
    const { subscription, endedAt } = sourceTermination;
    sourceChanged =
      current.source.phase !== "ended" ||
      (current.source.endedAt !== null && current.source.endedAt.getTime() > endedAt * 1000);
    yield* terminateAssignment(tx, tables, {
      customerRowId: current.customer.id,
      assignmentId: current.source.id,
      terminatedAt: new Date(endedAt * 1000),
      verifiedAt,
      now,
    });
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
        syncedAt: verifiedAt,
        updatedAt: now,
      },
    );
  }
  const unresolved = confirmedRequest?.outcome === "unresolved" ? confirmedRequest : undefined;
  if (confirmedRequest?.outcome === "confirmedFailure")
    return yield* Effect.fail(unknownEvidence());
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
    yield* tx.update(tables.synza_stripe_subscription, current.operation.id, {
      originalScheduleId: correlatedOperation.originalScheduleId,
      scheduleCreateRequestId: correlatedOperation.scheduleCreateRequestId,
      scheduleUpdateRequestId: correlatedOperation.scheduleUpdateRequestId,
      ...(confirmedRequest
        ? confirmedRequest.senderFinishedAt
          ? clearPurchaseAction
          : { pendingOutcome: "verifiedResult" as const }
        : retireAcceptedAction(correlatedOperation)),
      ...(targetClosure === "unverified"
        ? { outcomeReason: "schedule_closure_unverified" }
        : targetClosure === "retire"
          ? { outcomeReason: null }
          : {}),
      updatedAt: now,
    });
  }
  return { changed: targetClosure === "retire" || sourceChanged };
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
  const facts = yield* readProviderFacts(stripe, binding, event, (successor) =>
    transaction((tx) => readBinding(tx, options.tables, successor)),
  );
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
