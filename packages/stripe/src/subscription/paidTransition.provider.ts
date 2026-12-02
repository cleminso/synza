import { DateTime, Effect, Option, Schema } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { resourceId } from "#internal/stripeResource.ts";

import {
  paidTransitionError,
  transitionOperationMetadataKey,
  transitionRequestMetadataKey,
  transitionStepMetadataKey,
  transitionVersionMetadataKey,
  type PaidTransitionClearance,
  type PaidTransitionStep,
  type PaidTransitionStore,
} from "./paidTransition.storage.ts";
import type { PurchaseRequest as RequestStep } from "./paidTransition.storage.ts";
import { clearanceReached } from "./purchase.storage.ts";

/** The caller resolves these values from the admitted operation and its source. */
export type PaidTransitionContext = {
  readonly kind: "resume" | "schedule" | "free" | "upgrade" | "crossCurrencyCancellation";
  readonly operationId: string;
  readonly planVersionId: string;
  readonly accountId: string;
  readonly livemode: boolean;
  readonly stripeCustomerId: string;
  readonly sourceSubscriptionId: string;
  readonly sourceItemId: string;
  readonly sourcePriceId: string;
  /** The original source billing-period end, in Stripe seconds. */
  readonly boundary?: number | undefined;
  readonly targetPriceId?: string | undefined;
  readonly targetInterval?: "month" | "year" | undefined;
};

export type PaidTransitionResult =
  | { readonly kind: "resume"; readonly subscription: Stripe.Subscription }
  | { readonly kind: "upgrade"; readonly subscription: Stripe.Subscription }
  | {
      readonly kind: "schedule";
      readonly subscription: Stripe.Subscription;
      readonly schedule: Stripe.SubscriptionSchedule;
      readonly boundary: number;
    }
  | {
      readonly kind: "free";
      readonly subscription: Stripe.Subscription;
      readonly boundary: number;
      readonly request: RequestStep | undefined;
    }
  | {
      readonly kind: "crossCurrencyCancellation";
      readonly subscription: Stripe.Subscription;
      readonly boundary: number;
      readonly request: RequestStep | undefined;
      readonly sourceCancellation:
        | { readonly kind: "scheduled"; readonly boundary: number }
        | { readonly kind: "ended"; readonly boundary: number; readonly endedAt: number };
    };

type Options = {
  readonly stripe: Stripe;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
  readonly store: PaidTransitionStore;
};

function requireEvidence(condition: unknown, message: string): asserts condition {
  if (!condition) throw paidTransitionError(message);
}

function readStripe<A>(read: () => Promise<A>) {
  return Effect.tryPromise({
    try: read,
    catch: (error) =>
      error instanceof SynzaError
        ? error
        : paidTransitionError("Stripe did not confirm the original paid transition."),
  });
}

function verifySubscription(subscription: Stripe.Subscription, context: PaidTransitionContext) {
  requireEvidence(
    subscription.id === context.sourceSubscriptionId &&
      resourceId(subscription.customer) === context.stripeCustomerId &&
      subscription.livemode === context.livemode &&
      subscription.collection_method === "charge_automatically" &&
      subscription.status !== "canceled",
    "The source Subscription does not match the admitted purchase.",
  );
}

function sourceItem(subscription: Stripe.Subscription, context: PaidTransitionContext) {
  verifySubscription(subscription, context);
  const item = subscription.items.data[0];
  requireEvidence(
    !subscription.items.has_more &&
      subscription.items.data.length === 1 &&
      item?.id === context.sourceItemId &&
      item.quantity === 1 &&
      item.price.id === context.sourcePriceId &&
      (context.kind === "resume" || item.current_period_end === context.boundary) &&
      Number.isSafeInteger(item.current_period_start) &&
      item.current_period_start >= 0 &&
      Number.isSafeInteger(item.current_period_end) &&
      item.current_period_end > item.current_period_start &&
      subscription.pending_update === null &&
      subscription.trial_end === null &&
      subscription.pause_collection === null,
    "The source terms, billing boundary, or pending work changed.",
  );
  return item;
}

const loadSubscription = (options: Options, context: PaidTransitionContext) =>
  readStripe(async () => {
    const subscription = await options.stripe.subscriptions.retrieve(
      context.sourceSubscriptionId,
      {},
      stripeRequestOptions,
    );
    verifySubscription(subscription, context);
    return subscription;
  });

// @lat: [[stripe#Subscription operations]]
// This function returns provider facts, not accepted access or qualifying payment.
// The caller owns local resume/schedule/activation acceptance and must recheck
// operation eligibility in its database-only acceptance transaction.
export const continuePaidTransition = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
): Effect.fn.Return<PaidTransitionResult, SynzaError> {
  const retained = yield* options.store.read();
  // No provider observation can establish sender-stop proof retroactively.
  // Reentry must not read state-only cleanup results while their sender is active.
  if (retained.request && !retained.request.senderRevision)
    return yield* Effect.fail(
      paidTransitionError("The original paid transition sender is active."),
    );
  let observedSource: Stripe.Subscription | undefined;
  if (context.kind === "crossCurrencyCancellation") {
    const original = retained.request?.step === "cancelAtPeriodEnd" ? retained.request : undefined;
    if (original || retained.operation.sourceCancellationRequestId) {
      observedSource = yield* readStripe(() =>
        options.stripe.subscriptions.retrieve(
          context.sourceSubscriptionId,
          {},
          stripeRequestOptions,
        ),
      );
      if (observedSource.status === "canceled") {
        return yield* recoverClosedCrossCurrencySource(options, context, original, observedSource);
      }
    }
  }
  // @lat: [[subscriptions#Conflicting and future changes]]
  // A later cycle or external Plan edit must not hide already confirmed cleanup.
  // Reconcile only the original step here; no provider write is allowed before
  // the fresh source prerequisites below have passed.
  const retainedRelease =
    retained.request?.step === "releaseSchedule" ? retained.request : undefined;
  if (retainedRelease?.targetResourceId) {
    yield* releaseSchedule(options, context, retainedRelease.targetResourceId, true);
  }
  const retainedClear =
    retained.request?.step === "clearCancellation" ? retained.request : undefined;
  if (retainedClear) {
    yield* clearCancellation(options, context, true);
  }
  let subscription = observedSource ?? (yield* loadSubscription(options, context));
  yield* Effect.try({
    try: () => sourceItem(subscription, context),
    catch: (error) =>
      error instanceof SynzaError ? error : paidTransitionError("Source terms are invalid."),
  });
  const current = yield* options.store.read();
  if (
    context.kind !== "crossCurrencyCancellation" &&
    ((context.kind !== "schedule" &&
      clearanceReached(current.operation, "scheduleReleased") &&
      subscription.schedule !== null) ||
      (clearanceReached(current.operation, "cancellationCleared") &&
        (subscription.cancel_at_period_end || subscription.cancel_at !== null)))
  )
    return yield* Effect.fail(
      paidTransitionError("Later future intent conflicts with completed clearance."),
    );
  if (context.kind === "crossCurrencyCancellation") {
    // Target payment and terms must already be verified by the caller. Cross-
    // currency work must not silently clear preexisting future work.
    if (subscription.schedule !== null || subscription.pending_update !== null) {
      return yield* Effect.fail(
        new SynzaError({
          code: "CONFLICT",
          message: "Source future work conflicts with currency replacement.",
        }),
      );
    }
    if (
      (subscription.cancel_at_period_end || subscription.cancel_at !== null) &&
      retained.request?.step !== "cancelAtPeriodEnd" &&
      !retained.operation.sourceCancellationRequestId
    )
      return yield* Effect.fail(
        new SynzaError({
          code: "CONFLICT",
          message: "Source cancellation belongs to other future work.",
        }),
      );
    return yield* setPeriodEndCancellation(options, context, subscription);
  }
  if (context.kind === "schedule") {
    if (subscription.cancel_at_period_end || subscription.cancel_at !== null) {
      // Clear cancellation before attaching a schedule. This is a separate,
      // confirmed step, not a competing update while a schedule is attached.
      if (subscription.schedule !== null) {
        return yield* Effect.fail(
          paidTransitionError("A schedule and independent cancellation require reconciliation."),
        );
      }
      subscription = yield* clearCancellation(options, context);
    }
    return yield* scheduleChange(options, context, subscription);
  }
  const currentAction = current.request;
  const release = currentAction?.step === "releaseSchedule" ? currentAction : undefined;
  const scheduleId = release?.targetResourceId ?? resourceId(subscription.schedule);
  if (scheduleId) {
    yield* releaseSchedule(options, context, scheduleId);
    subscription = yield* loadSubscription(options, context);
    if (subscription.schedule !== null) {
      return yield* Effect.fail(
        paidTransitionError("Schedule release did not clear the source schedule."),
      );
    }
  }
  if (!scheduleId) yield* options.store.advanceClearance("scheduleReleased");
  if (context.kind === "free")
    return yield* setPeriodEndCancellation(options, context, subscription);
  const clear = currentAction?.step === "clearCancellation" ? currentAction : undefined;
  if (clear || subscription.cancel_at_period_end || subscription.cancel_at !== null) {
    subscription = yield* clearCancellation(options, context);
  }
  if (
    subscription.schedule !== null ||
    subscription.cancel_at_period_end ||
    subscription.cancel_at !== null
  ) {
    return yield* Effect.fail(paidTransitionError("Resume clearance is not confirmed."));
  }
  if (!(yield* options.store.read()).request)
    yield* options.store.advanceClearance("cancellationCleared");
  yield* Effect.try({
    try: () => sourceItem(subscription, context),
    catch: () => paidTransitionError("Confirmed source terms are invalid."),
  });
  return { kind: context.kind === "upgrade" ? "upgrade" : "resume", subscription };
});

const metadataSchema = Schema.Record(Schema.String, Schema.String);
const cancellationParameters = Schema.Struct({
  cancel_at_period_end: Schema.Boolean,
  metadata: metadataSchema,
});
const stripeTimestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const scheduleUpdateParameters = Schema.Struct({
  end_behavior: Schema.Literal("release"),
  proration_behavior: Schema.Literal("none"),
  metadata: metadataSchema,
  phases: Schema.Array(
    Schema.Struct({
      start_date: stripeTimestamp,
      end_date: Schema.optionalKey(stripeTimestamp),
      duration: Schema.optionalKey(
        Schema.Struct({
          interval: Schema.Literals(["month", "year"]),
          interval_count: Schema.Literal(1),
        }),
      ),
      items: Schema.Array(Schema.Struct({ price: Schema.String, quantity: Schema.Literal(1) })),
      metadata: metadataSchema,
      proration_behavior: Schema.Literal("none"),
      billing_cycle_anchor: Schema.optionalKey(Schema.String),
    }),
  ),
});

// The decoder checks retained wire data before every original send or retry.
const validateRequest = Effect.fnUntraced(function* (
  request: RequestStep,
  context: PaidTransitionContext,
  step: PaidTransitionStep,
) {
  if (
    request.accountId !== context.accountId ||
    request.livemode !== context.livemode ||
    request.step !== step ||
    !request.firstAttemptAt ||
    !request.parameters
  )
    return yield* Effect.fail(
      paidTransitionError("The retained paid request identity is invalid."),
    );
  if (step !== "createSchedule" && step !== "releaseSchedule") {
    const value = request.parameters.metadata;
    const captured = yield* Schema.decodeUnknownEffect(metadataSchema)(value).pipe(
      Effect.mapError(() => paidTransitionError("The retained paid request metadata is invalid.")),
    );
    if (
      captured[transitionOperationMetadataKey] !== context.operationId ||
      captured[transitionVersionMetadataKey] !== context.planVersionId ||
      captured[transitionStepMetadataKey] !== step ||
      captured[transitionRequestMetadataKey] !== request.requestId
    )
      return yield* Effect.fail(
        paidTransitionError("The retained paid request belongs to another operation."),
      );
  }
});

// Each selected operation supplies its own send and evidence rules. This helper
// only owns the common frozen-request transport boundary, not a saga or acceptance.
export const sendPaidTransitionRequest = Effect.fnUntraced(function* <A>(
  options: Pick<Options, "apiKey" | "stripeConfig">,
  store: PaidTransitionStore,
  request: RequestStep,
  send: (stripe: Stripe) => Effect.Effect<A, SynzaError>,
) {
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig, request);
  const result = yield* Effect.result(send(stripe));
  // An uncertain checkpoint must not permit an additional sender. A process
  // death before this write leaves the original sender unresolved.
  yield* store.finish(request);
  return yield* Effect.fromResult(result);
}, Effect.uninterruptible);

const sendOriginal = Effect.fnUntraced(function* <A>(
  options: Options,
  context: PaidTransitionContext,
  step: PaidTransitionStep,
  request: RequestStep,
  send: (
    stripe: Stripe,
    parameters: NonNullable<RequestStep["parameters"]>,
    request: RequestStep,
  ) => Promise<A>,
) {
  yield* validateRequest(request, context, step);
  return yield* sendPaidTransitionRequest(options, options.store, request, (stripe) =>
    readStripe(() => send(stripe, request.parameters!, request)),
  );
});

const releaseSchedule = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
  scheduleId: string,
  reconcileOnly = false,
) {
  const prepared = yield* options.store.prepare({
    kind: "releaseSchedule",
    targetResourceId: scheduleId,
  });
  const request = prepared.request;
  yield* validateRequest(request, context, "releaseSchedule");
  if (
    request.parameters?.preserve_cancel_date !== true ||
    Object.keys(request.parameters).length !== 1
  ) {
    return yield* Effect.fail(
      paidTransitionError("The original schedule release parameters are invalid."),
    );
  }
  const send = (client: Stripe) =>
    client.subscriptionSchedules.release(scheduleId, request.parameters, {
      ...stripeRequestOptions,
      idempotencyKey: request.requestId,
    });
  if (reconcileOnly && prepared.send) {
    return yield* Effect.fail(
      paidTransitionError("The original schedule release request is unavailable."),
    );
  }
  // State-only release evidence must be read after this sender stopped.
  const stoppedAt = request.senderRevision;
  if (!prepared.send && !stoppedAt)
    return yield* Effect.fail(
      paidTransitionError("The original schedule release sender is active."),
    );
  let executed = prepared.send;
  let schedule = prepared.send
    ? yield* sendOriginal(options, context, "releaseSchedule", request, send)
    : yield* readStripe(() =>
        options.stripe.subscriptionSchedules.retrieve(scheduleId, {}, stripeRequestOptions),
      );
  if (
    !reconcileOnly &&
    !prepared.send &&
    schedule.status !== "released" &&
    request.observedResourceId === undefined
  ) {
    const retry = yield* options.store.claimRetry(request);
    if (retry) {
      schedule = yield* sendOriginal(options, context, "releaseSchedule", retry, send);
      executed = true;
    }
  }
  if (reconcileOnly && schedule.status !== "released") return;
  if (
    schedule.id !== scheduleId ||
    schedule.livemode !== context.livemode ||
    resourceId(schedule.customer) !== context.stripeCustomerId ||
    schedule.status !== "released" ||
    resourceId(schedule.released_subscription) !== context.sourceSubscriptionId ||
    schedule.subscription !== null
  )
    return yield* Effect.fail(
      paidTransitionError("The original schedule release is not confirmed."),
    );
  yield* options.store.confirm(
    request,
    schedule.id,
    { kind: "scheduleReleased", scheduleId },
    executed ? undefined : (stoppedAt ?? undefined),
  );
});

const clearCancellation = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
  reconcileOnly = false,
) {
  const prepared = yield* options.store.prepare({
    kind: "clearCancellation",
    targetResourceId: context.sourceSubscriptionId,
  });
  const subscription = yield* cancellationStep(options, context, prepared, false, reconcileOnly);
  return subscription;
});

const setPeriodEndCancellation = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
  subscription: Stripe.Subscription,
) {
  requireEvidence(context.boundary !== undefined, "Cancellation requires its original boundary.");
  if (subscription.schedule !== null)
    return yield* Effect.fail(paidTransitionError("Cancellation still has an attached schedule."));
  const checkpoint = yield* options.store.read();
  if (!checkpoint.request && checkpoint.operation.sourceCancellationRequestId) {
    if (!subscription.cancel_at_period_end || subscription.cancel_at !== context.boundary)
      return yield* Effect.fail(
        paidTransitionError("The accepted source cancellation no longer matches."),
      );
    return context.kind === "free"
      ? { kind: "free" as const, subscription, boundary: context.boundary, request: undefined }
      : {
          kind: "crossCurrencyCancellation" as const,
          subscription,
          boundary: context.boundary,
          request: undefined,
          sourceCancellation: { kind: "scheduled" as const, boundary: context.boundary },
        };
  }
  const prepared = yield* options.store.prepare({
    kind: "cancelAtPeriodEnd",
    targetResourceId: context.sourceSubscriptionId,
  });
  const confirmed = yield* cancellationStep(options, context, prepared, true);
  if (context.kind === "free") {
    return {
      kind: "free" as const,
      subscription: confirmed,
      boundary: context.boundary,
      request: prepared.request,
    };
  }
  return {
    kind: "crossCurrencyCancellation" as const,
    subscription: confirmed,
    boundary: context.boundary,
    request: prepared.request,
    sourceCancellation: { kind: "scheduled" as const, boundary: context.boundary },
  };
});

// @lat: [[subscriptions#Cross-currency replacement]]
// Only the original source-cancel operation can recover paid-period closure.
// Target payment and local replacement remain the caller's separate gates.
const recoverClosedCrossCurrencySource = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
  request: RequestStep | undefined,
  subscription: Stripe.Subscription,
): Effect.fn.Return<
  Extract<PaidTransitionResult, { kind: "crossCurrencyCancellation" }>,
  SynzaError
> {
  requireEvidence(context.boundary !== undefined, "Source closure requires its original boundary.");
  const boundary = context.boundary;
  if (request) yield* validateRequest(request, context, "cancelAtPeriodEnd");
  const checkpoint = yield* options.store.read();
  if (!request && !checkpoint.operation.sourceCancellationRequestId)
    return yield* Effect.fail(
      paidTransitionError("The original source cancellation is unavailable."),
    );
  yield* Effect.try({
    try: () => {
      const item = subscription.items.data[0];
      requireEvidence(
        context.kind === "crossCurrencyCancellation" &&
          (!request ||
            (request.targetResourceId === context.sourceSubscriptionId &&
              request.parameters.cancel_at_period_end === true &&
              (request.observedResourceId === undefined ||
                request.observedResourceId === context.sourceSubscriptionId))) &&
          subscription.id === context.sourceSubscriptionId &&
          resourceId(subscription.customer) === context.stripeCustomerId &&
          subscription.livemode === context.livemode &&
          subscription.collection_method === "charge_automatically" &&
          subscription.status === "canceled" &&
          subscription.schedule === null &&
          subscription.pending_update === null &&
          subscription.pause_collection === null &&
          subscription.trial_end === null &&
          !subscription.items.has_more &&
          subscription.items.data.length === 1 &&
          item?.id === context.sourceItemId &&
          item.quantity === 1 &&
          item.price.id === context.sourcePriceId &&
          Number.isSafeInteger(context.boundary) &&
          Number.isSafeInteger(item.current_period_start) &&
          item.current_period_start >= 0 &&
          boundary > item.current_period_start &&
          item.current_period_end === context.boundary &&
          subscription.ended_at === context.boundary &&
          subscription.canceled_at !== null &&
          Number.isSafeInteger(subscription.canceled_at) &&
          subscription.canceled_at >= item.current_period_start &&
          subscription.canceled_at < context.boundary &&
          subscription.cancellation_details?.reason === "cancellation_requested" &&
          (subscription.cancel_at === null || subscription.cancel_at === context.boundary),
        "The original source did not establish exact paid-period closure.",
      );
    },
    catch: (error) =>
      error instanceof SynzaError
        ? error
        : paidTransitionError("Source closure evidence is invalid."),
  });
  if (request)
    yield* options.store.confirm(
      request,
      subscription.id,
      undefined,
      request.senderRevision ?? undefined,
    );
  return {
    kind: "crossCurrencyCancellation",
    subscription,
    boundary: context.boundary,
    request,
    sourceCancellation: { kind: "ended", boundary: context.boundary, endedAt: context.boundary },
  };
});

const cancellationStep = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
  prepared: { readonly request: RequestStep; readonly send: boolean },
  cancel: boolean,
  reconcileOnly = false,
) {
  const { request } = prepared;
  const step = cancel ? "cancelAtPeriodEnd" : "clearCancellation";
  yield* validateRequest(request, context, step);
  const parameters = yield* Schema.decodeUnknownEffect(cancellationParameters)(
    request.parameters,
  ).pipe(Effect.mapError(() => paidTransitionError("Frozen cancellation parameters are invalid.")));
  if (parameters.cancel_at_period_end !== cancel)
    return yield* Effect.fail(paidTransitionError("Frozen cancellation intent differs."));
  if (reconcileOnly && prepared.send) {
    return yield* Effect.fail(
      paidTransitionError("The original cancellation clearance request is unavailable."),
    );
  }
  const send = (client: Stripe) =>
    client.subscriptions.update(context.sourceSubscriptionId, request.parameters, {
      ...stripeRequestOptions,
      idempotencyKey: request.requestId,
    });
  // Capture stop proof before the read. A retry can clear it during verification.
  // Verified state alone does not prove that the original SDK invocation executed.
  const stoppedAt = request.senderRevision;
  if (!prepared.send && !stoppedAt)
    return yield* Effect.fail(paidTransitionError("The original cancellation sender is active."));
  let executed = prepared.send;
  let subscription = prepared.send
    ? yield* sendOriginal(options, context, step, request, send)
    : yield* loadSubscription(options, context);
  const matches = (value: Stripe.Subscription) =>
    value.schedule === null &&
    value.cancel_at_period_end === cancel &&
    (cancel ? value.cancel_at === context.boundary : value.cancel_at === null);
  // @lat: [[subscriptions#Cross-currency replacement]]
  // A different cancellation boundary must not authorize overwriting external
  // future work. Matching owned state does not require historical causation.
  if (
    context.kind === "crossCurrencyCancellation" &&
    (subscription.cancel_at_period_end || subscription.cancel_at !== null) &&
    !matches(subscription)
  )
    return yield* Effect.fail(
      paidTransitionError("The source cancellation belongs to another request."),
    );
  if (
    !reconcileOnly &&
    !prepared.send &&
    !matches(subscription) &&
    request.observedResourceId === undefined
  ) {
    const retry = yield* options.store.claimRetry(request);
    if (retry) {
      subscription = yield* sendOriginal(options, context, step, retry, send);
      executed = true;
    }
  }
  if (reconcileOnly && !matches(subscription)) return subscription;
  yield* Effect.try({
    try: () => {
      verifySubscription(subscription, context);
      if (cancel) sourceItem(subscription, context);
      requireEvidence(matches(subscription), "The original cancellation setting is not confirmed.");
    },
    catch: (error) =>
      error instanceof SynzaError
        ? error
        : paidTransitionError("Cancellation evidence is invalid."),
  });
  const clearance: PaidTransitionClearance | undefined = cancel
    ? undefined
    : { kind: "cancellationCleared", subscriptionId: context.sourceSubscriptionId };
  yield* options.store.confirm(
    request,
    subscription.id,
    clearance,
    executed ? undefined : (stoppedAt ?? undefined),
  );
  return subscription;
});

export const recoverScheduleCreation = Effect.fnUntraced(function* (
  stripe: Stripe,
  livemode: boolean,
  idempotencyKey: string | undefined,
) {
  return yield* readStripe(async () => {
    requireEvidence(idempotencyKey, "The original schedule creation key is unavailable.");
    const matches: Stripe.SubscriptionSchedule[] = [];
    // Events have limited provider retention. An empty result does not establish
    // failure. Callers own resource verification and permission to retry.
    for await (const event of stripe.events.list(
      { type: "subscription_schedule.created", limit: 100 },
      stripeRequestOptions,
    )) {
      if (event.request?.idempotency_key !== idempotencyKey || event.livemode !== livemode)
        continue;
      if (event.type === "subscription_schedule.created") matches.push(event.data.object);
    }
    requireEvidence(
      matches.length <= 1,
      "Multiple schedule creation events match the original request.",
    );
    return matches[0];
  });
});

const scheduleChange = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
  subscription: Stripe.Subscription,
): Effect.fn.Return<Extract<PaidTransitionResult, { kind: "schedule" }>, SynzaError> {
  requireEvidence(context.boundary !== undefined, "Scheduling requires its original boundary.");
  const boundary = context.boundary;
  if (!context.targetPriceId || !context.targetInterval)
    return yield* Effect.fail(paidTransitionError("The scheduled target mapping is missing."));
  const retained = yield* options.store.read();
  const update = retained.request?.step === "updateSchedule" ? retained.request : undefined;
  const stoppedAt = update?.senderRevision;
  if (update && !stoppedAt)
    return yield* Effect.fail(
      paidTransitionError("The original schedule update sender is active."),
    );
  const create = retained.request?.step === "createSchedule" ? retained.request : undefined;
  const attachedScheduleId = resourceId(subscription.schedule);
  if (
    clearanceReached(retained.operation, "cancellationCleared") &&
    attachedScheduleId &&
    attachedScheduleId !== retained.originalScheduleId &&
    (retained.originalScheduleId !== null || !create)
  )
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "The attached schedule conflicts with the original scheduled change.",
      }),
    );
  let scheduleId = retained.originalScheduleId ?? (create ? undefined : attachedScheduleId);
  if (!scheduleId) {
    const prepared = yield* options.store.prepare({
      kind: "createSchedule",
      sourceSubscriptionId: context.sourceSubscriptionId,
    });
    const request = prepared.request;
    yield* validateRequest(request, context, "createSchedule");
    if (
      request.parameters?.from_subscription !== context.sourceSubscriptionId ||
      Object.keys(request.parameters).length !== 1
    ) {
      return yield* Effect.fail(
        paidTransitionError("The original schedule creation parameters are inconsistent."),
      );
    }
    const send = (client: Stripe) =>
      client.subscriptionSchedules.create(request.parameters, {
        ...stripeRequestOptions,
        idempotencyKey: request.requestId,
      });
    let created: Stripe.SubscriptionSchedule | undefined;
    if (prepared.send)
      created = yield* sendOriginal(options, context, "createSchedule", request, send);
    else {
      const event = yield* recoverScheduleCreation(
        options.stripe,
        context.livemode,
        request.requestId,
      );
      if (event) created = event;
      else {
        const retry = yield* options.store.claimRetry(request);
        if (retry) created = yield* sendOriginal(options, context, "createSchedule", retry, send);
      }
    }
    if (
      !created ||
      created.livemode !== context.livemode ||
      resourceId(created.customer) !== context.stripeCustomerId ||
      resourceId(created.subscription) !== context.sourceSubscriptionId ||
      created.status !== "active"
    )
      return yield* Effect.fail(
        paidTransitionError("The original schedule creation is unconfirmed."),
      );
    scheduleId = created.id;
    yield* options.store.confirm(request, scheduleId);
  }
  const schedule = yield* readStripe(() =>
    options.stripe.subscriptionSchedules.retrieve(scheduleId, {}, stripeRequestOptions),
  );
  if (
    schedule.id !== scheduleId ||
    schedule.status !== "active" ||
    schedule.livemode !== context.livemode ||
    resourceId(schedule.customer) !== context.stripeCustomerId ||
    resourceId(schedule.subscription) !== context.sourceSubscriptionId
  )
    return yield* Effect.fail(
      paidTransitionError("The original schedule ownership is unconfirmed."),
    );
  if (attachedScheduleId && attachedScheduleId !== scheduleId)
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "The attached schedule conflicts with the original scheduled change.",
      }),
    );
  if (!update && retained.operation.scheduleUpdateRequestId) {
    if (!matchesSchedule(schedule, context, { targetResourceId: scheduleId }))
      return yield* Effect.fail(
        paidTransitionError("The accepted scheduled target no longer matches."),
      );
    return { kind: "schedule", subscription, schedule, boundary: context.boundary };
  }
  const prepared = yield* options.store.prepare({
    kind: "updateSchedule",
    scheduleId,
    priceId: context.targetPriceId,
    sourcePhase: () => captureScheduleSourcePhase(schedule, context),
  });
  const { request } = prepared;
  yield* validateRequest(request, context, "updateSchedule");
  if (!prepared.send && (!stoppedAt || request.senderRevision !== stoppedAt))
    return yield* Effect.fail(paidTransitionError("The original schedule update sender changed."));
  const parameters = request.parameters;
  if (!parameters)
    return yield* Effect.fail(paidTransitionError("The frozen schedule update is missing."));
  const frozen = yield* Schema.decodeUnknownEffect(scheduleUpdateParameters)(parameters).pipe(
    Effect.mapError(() => paidTransitionError("The frozen schedule phases are invalid.")),
  );
  const current = frozen.phases[0];
  const target = frozen.phases[1];
  if (
    frozen.phases.length !== 2 ||
    current?.end_date !== context.boundary ||
    current.start_date >= context.boundary ||
    current.items.length !== 1 ||
    current.items[0]?.price !== context.sourcePriceId ||
    target?.start_date !== context.boundary ||
    target.items.length !== 1 ||
    target.items[0]?.price !== context.targetPriceId ||
    target.duration?.interval !== context.targetInterval ||
    target.billing_cycle_anchor !== "phase_start"
  )
    return yield* Effect.fail(
      paidTransitionError("The original schedule differs from the captured target."),
    );
  const send = (client: Stripe) =>
    client.subscriptionSchedules.update(
      scheduleId,
      parameters as Stripe.SubscriptionScheduleUpdateParams,
      { ...stripeRequestOptions, idempotencyKey: request.requestId },
    );
  let executed = prepared.send;
  let confirmed = prepared.send
    ? yield* sendOriginal(options, context, "updateSchedule", request, send)
    : schedule;
  // Original correlation with different phases is conflicting provider evidence.
  // A cached same-key response must not hide a later external phase edit.
  if (
    !prepared.send &&
    !matchesSchedule(confirmed, context, request) &&
    request.observedResourceId === undefined &&
    confirmed.metadata?.[transitionRequestMetadataKey] !== request.requestId
  ) {
    // An incompatible future phase is competing work, not permission to replay
    // a cached update over the state that was just observed.
    if (confirmed.phases.some((phase) => phase.start_date >= boundary))
      return yield* Effect.fail(
        paidTransitionError("The observed schedule has conflicting future work."),
      );
    const retry = yield* options.store.claimRetry(request);
    if (retry) {
      confirmed = yield* sendOriginal(options, context, "updateSchedule", retry, send);
      executed = true;
    }
  }
  if (!matchesSchedule(confirmed, context, request))
    return yield* Effect.fail(
      paidTransitionError("The original scheduled target is not confirmed."),
    );
  yield* options.store.confirm(
    request,
    confirmed.id,
    undefined,
    executed ? undefined : (stoppedAt ?? undefined),
  );
  return { kind: "schedule", subscription, schedule: confirmed, boundary: context.boundary };
});

function captureScheduleSourcePhase(
  schedule: Stripe.SubscriptionSchedule,
  context: PaidTransitionContext,
): Stripe.SubscriptionScheduleUpdateParams.Phase {
  requireEvidence(context.boundary !== undefined, "The source schedule boundary is missing.");
  const phase = schedule.phases.find(
    (candidate) => candidate.start_date === schedule.current_phase?.start_date,
  );
  requireEvidence(
    schedule.status === "active" &&
      schedule.livemode === context.livemode &&
      resourceId(schedule.customer) === context.stripeCustomerId &&
      resourceId(schedule.subscription) === context.sourceSubscriptionId &&
      phase &&
      phase.start_date < context.boundary &&
      phase.end_date === context.boundary &&
      phase.items.length === 1 &&
      resourceId(phase.items[0]?.price) === context.sourcePriceId &&
      phase.items[0]?.quantity === 1,
    "The schedule source phase does not match the original billing boundary.",
  );
  // Do not silently drop settings that this adapter does not yet round-trip.
  requireEvidence(
    phase.add_invoice_items.length === 0 &&
      phase.application_fee_percent === null &&
      phase.billing_thresholds === null &&
      phase.invoice_settings === null &&
      phase.on_behalf_of === null &&
      phase.transfer_data === null &&
      phase.trial_end === null &&
      phase.trial !== true &&
      phase.items[0].billing_thresholds === null,
    "This schedule phase has settings that require explicit reconciliation.",
  );
  const item = phase.items[0];
  const preserveDiscount = (discount: Stripe.SubscriptionSchedule.Phase.Discount) => {
    const id = resourceId(discount.discount);
    if (id) return { discount: id };
    const promotionCode = resourceId(discount.promotion_code);
    if (promotionCode) return { promotion_code: promotionCode };
    const coupon = resourceId(discount.coupon);
    requireEvidence(coupon, "A current phase discount cannot be preserved.");
    return { coupon };
  };
  return {
    start_date: phase.start_date,
    end_date: context.boundary,
    items: [
      {
        price: context.sourcePriceId,
        quantity: 1,
        metadata: item.metadata ?? {},
        tax_rates: item.tax_rates?.map((rate) => resourceId(rate)!) ?? [],
        discounts: item.discounts?.map(preserveDiscount) ?? [],
      },
    ],
    metadata: phase.metadata ?? {},
    proration_behavior: "none",
    ...(phase.currency === null ? {} : { currency: phase.currency }),
    ...(phase.collection_method === null ? {} : { collection_method: phase.collection_method }),
    ...(phase.default_payment_method === null
      ? {}
      : { default_payment_method: resourceId(phase.default_payment_method) }),
    default_tax_rates: phase.default_tax_rates?.map((rate) => resourceId(rate)!) ?? [],
    ...(phase.description === null ? {} : { description: phase.description }),
    ...(phase.discounts === null ? {} : { discounts: phase.discounts.map(preserveDiscount) }),
    ...(phase.billing_cycle_anchor === null
      ? {}
      : { billing_cycle_anchor: phase.billing_cycle_anchor }),
    ...(phase.automatic_tax === undefined
      ? {}
      : {
          automatic_tax: {
            enabled: phase.automatic_tax.enabled,
            ...(phase.automatic_tax.liability === null
              ? {}
              : {
                  liability: {
                    type: phase.automatic_tax.liability.type,
                    ...(phase.automatic_tax.liability.account === undefined
                      ? {}
                      : {
                          account: resourceId(phase.automatic_tax.liability.account),
                        }),
                  },
                }),
          },
        }),
  };
}

function matchesSchedule(
  schedule: Stripe.SubscriptionSchedule,
  context: PaidTransitionContext,
  request: Pick<RequestStep, "targetResourceId">,
) {
  if (context.boundary === undefined) return false;
  const boundary = context.boundary;
  const start = DateTime.make(context.boundary * 1000);
  if (Option.isNone(start) || !context.targetInterval) return false;
  // @lat: [[stripe#Subscription operations]]
  // The phase resets its anchor at this UTC start. Stripe clamps short months
  // and leap years; Effect's calendar addition preserves that rule and clock time.
  const expectedEnd =
    DateTime.toEpochMillis(
      DateTime.add(start.value, context.targetInterval === "month" ? { months: 1 } : { years: 1 }),
    ) / 1000;
  const future = schedule.phases.filter((phase) => phase.start_date >= boundary);
  const target = future[0];
  const current = schedule.phases.find(
    (phase) => phase.start_date === schedule.current_phase?.start_date,
  );
  return (
    schedule.id === request.targetResourceId &&
    schedule.status === "active" &&
    schedule.livemode === context.livemode &&
    resourceId(schedule.customer) === context.stripeCustomerId &&
    resourceId(schedule.subscription) === context.sourceSubscriptionId &&
    schedule.end_behavior === "release" &&
    current?.end_date === context.boundary &&
    current.items.length === 1 &&
    resourceId(current.items[0]?.price) === context.sourcePriceId &&
    current.items[0]?.quantity === 1 &&
    future.length === 1 &&
    target?.start_date === context.boundary &&
    target.end_date === expectedEnd &&
    target.items.length === 1 &&
    resourceId(target.items[0]?.price) === context.targetPriceId &&
    target.items[0]?.quantity === 1 &&
    (target.collection_method ?? schedule.default_settings?.collection_method) ===
      "charge_automatically" &&
    target.proration_behavior === "none" &&
    target.billing_cycle_anchor === "phase_start"
  );
}
