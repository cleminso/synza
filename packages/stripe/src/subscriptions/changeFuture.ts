import { DateTime, Effect, Exit, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  completePurchase,
  notifySubscriptionChange,
  type SubscribeResult,
} from "synza/subscription";

import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { resourceId } from "#provider/resources.ts";
import { stripeDestination } from "#provider/scope.ts";
import { matchesScheduledTargetPhase, scheduledPeriodEnd } from "#subscriptions/appliedTerms.ts";
import type {
  PurchaseExecutionConfig,
  PaidPurchaseExecutionTables as PaidPurchaseTables,
} from "#subscriptions/execute.ts";
import {
  acceptAssignmentObservation,
  assertAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
  resolveAssignmentObservation,
} from "#subscriptions/observations.ts";
import { paidTransitionError } from "#subscriptions/purchase.ts";
import {
  clearanceReached,
  purchaseActionRequestId,
  readOpenPurchaseAction,
  readPurchaseActionOwner,
  stagePurchaseAction,
  readPurchaseActionResult,
  clearPurchaseAction,
  readPurchaseSource,
  assertOperationScope,
  verifiedPaidRequestCorrelation,
  type PaidClearancePhase,
  makePurchaseFacts,
  retireAcceptedAction,
  samePurchaseAction,
} from "#subscriptions/purchase.ts";
import type { PurchaseActionIdentity } from "#subscriptions/purchase.ts";
import { readPreparedSource } from "#subscriptions/purchase.ts";
import {
  clearLocalFuture,
  preparePaidPurchase,
  readPaidPurchase,
  readFuturePurchases,
} from "#subscriptions/source.ts";

import { makeSubscriptionRead } from "./read.ts";

type RequestStep = PurchaseActionIdentity;
type PaidTransitionStep = Exclude<RequestStep["step"], undefined>;
export type PaidTransitionClearance =
  | { readonly kind: "scheduleReleased"; readonly scheduleId: string }
  | { readonly kind: "cancellationCleared"; readonly subscriptionId: string };
type SourceObservation = Effect.Success<ReturnType<typeof readAssignmentObservation>>;

/** The caller resolves these values from the admitted operation and its source. */
export type PaidTransitionContext = {
  readonly kind: "resume" | "schedule" | "free" | "crossCurrencyCancellation";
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
  | {
      readonly kind: "schedule";
      readonly subscription: Stripe.Subscription;
      readonly schedule: Stripe.SubscriptionSchedule;
      readonly boundary: number;
      readonly request?: RequestStep | undefined;
    }
  | {
      readonly kind: "free";
      readonly subscription: Stripe.Subscription;
      readonly boundary: number;
      readonly request: PurchaseActionIdentity | undefined;
    }
  | {
      readonly kind: "crossCurrencyCancellation";
      readonly subscription: Stripe.Subscription;
      readonly boundary: number;
      readonly request: PurchaseActionIdentity | undefined;
      readonly sourceCancellation:
        | { readonly kind: "scheduled"; readonly boundary: number }
        | { readonly kind: "ended"; readonly boundary: number; readonly endedAt: number };
    };

type Options = {
  readonly db: JazzDb;
  readonly tables: PaidPurchaseTables;
  readonly operationId: string;
  readonly stripe: Stripe;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
  readonly recordClearance?: ((customerId: string) => void) | undefined;
};

const transaction = <A, E>(
  options: Pick<Options, "db">,
  body: (tx: JazzTransaction) => Effect.Effect<A, E>,
) => billingTransaction(options.db, body).pipe(Effect.mapError(publicBillingError));

export const readFutureAction = Effect.fnUntraced(function* (
  options: Pick<Options, "db" | "tables" | "operationId">,
) {
  const state = yield* transaction(options, (tx) =>
    readOpenPurchaseAction(tx, options.tables, options.operationId),
  );
  return { ...state, originalScheduleId: state.operation.originalScheduleId };
});

export const checkSourceMutation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operation: Effect.Success<ReturnType<typeof readOpenPurchaseAction>>["operation"],
  expected: {
    readonly operationId: string;
    readonly planVersionId: string;
    readonly accountId: string;
    readonly livemode: boolean;
    readonly sourceSubscriptionId: string;
    readonly stripeCustomerId: string;
    readonly sourceItemId: string;
    readonly sourcePriceId: string;
    readonly requirePreparedSource: boolean;
  },
) {
  yield* Effect.try({
    try: () => {
      assertOperationScope(operation, expected);
      if (expected.requirePreparedSource) readPreparedSource(operation, true);
      requireEvidence(
        operation.id === expected.operationId &&
          operation.planVersionId === expected.planVersionId &&
          operation.sourceSubscriptionId === expected.sourceSubscriptionId &&
          operation.stripeCustomerId === expected.stripeCustomerId,
        "The source mutation target differs.",
      );
    },
    catch: () => paidTransitionError("The original source preparation is unavailable."),
  });
  const { applied } = yield* readPurchaseSource(tx, tables, operation);
  if (
    applied.subscriptionItemId !== expected.sourceItemId ||
    applied.priceId !== expected.sourcePriceId
  )
    return yield* Effect.fail(
      paidTransitionError("The source item differs from its accepted owner."),
    );
});

export function transitionMetadata(
  context: Pick<PaidTransitionContext, "operationId" | "planVersionId">,
  request: RequestStep,
) {
  return {
    synza_operation_id: context.operationId,
    synza_plan_version_id: context.planVersionId,
    synza_request_id: request.requestId,
    synza_transition_step: request.step!,
  };
}

export const admitScheduleRelease = Effect.fnUntraced(function* (
  options: Pick<Options, "db" | "tables" | "operationId">,
  context: PaidTransitionContext,
  scheduleId: string,
) {
  return yield* transaction(options, (tx) =>
    Effect.gen(function* () {
      const { operation, request } = yield* readOpenPurchaseAction(
        tx,
        options.tables,
        options.operationId,
      );
      if (request) {
        if (request.step !== "releaseSchedule" || request.targetResourceId !== scheduleId)
          return yield* Effect.fail(
            paidTransitionError("An earlier action requires reconciliation."),
          );
        return { request, send: false };
      }
      if (clearanceReached(operation, "scheduleReleased"))
        return yield* Effect.fail(paidTransitionError("Schedule clearance is already accepted."));
      yield* checkSourceMutation(tx, options.tables, operation, {
        ...context,
        requirePreparedSource: context.kind !== "resume",
      });
      const admitted = yield* stagePurchaseAction(tx, options.tables, operation, {
        pendingKind: "releaseSchedule",
        pendingTargetId: scheduleId,
        pendingSourcePhase: null,
      });
      return { request: admitted, send: true };
    }),
  );
});

const admitCancellation = Effect.fnUntraced(function* (
  options: Pick<Options, "db" | "tables" | "operationId">,
  context: PaidTransitionContext,
  cancel: boolean,
) {
  return yield* transaction(options, (tx) =>
    Effect.gen(function* () {
      const { operation, request } = yield* readOpenPurchaseAction(
        tx,
        options.tables,
        options.operationId,
      );
      const kind = cancel ? "cancelAtPeriodEnd" : "clearCancellation";
      if (request) {
        if (request.step !== kind || request.targetResourceId !== context.sourceSubscriptionId)
          return yield* Effect.fail(
            paidTransitionError("An earlier action requires reconciliation."),
          );
        return { request, send: false };
      }
      if (
        cancel
          ? operation.sourceCancellationConfirmed
          : clearanceReached(operation, "cancellationCleared")
      )
        return yield* Effect.fail(
          paidTransitionError("Cancellation progress is already accepted."),
        );
      yield* checkSourceMutation(tx, options.tables, operation, {
        ...context,
        requirePreparedSource: context.kind !== "resume",
      });
      const admitted = yield* stagePurchaseAction(tx, options.tables, operation, {
        pendingKind: kind,
        pendingTargetId: null,
        pendingSourcePhase: null,
      });
      return { request: admitted, send: true };
    }),
  );
});

export const admitScheduleCreation = Effect.fnUntraced(function* (
  options: Pick<Options, "db" | "tables" | "operationId">,
  context: PaidTransitionContext,
) {
  return yield* transaction(options, (tx) =>
    Effect.gen(function* () {
      const { operation, request } = yield* readOpenPurchaseAction(
        tx,
        options.tables,
        options.operationId,
      );
      if (request) {
        if (request.step !== "createSchedule")
          return yield* Effect.fail(
            paidTransitionError("An earlier action requires reconciliation."),
          );
        return { request, send: false };
      }
      if (operation.originalScheduleId)
        return yield* Effect.fail(paidTransitionError("The original schedule is already bound."));
      yield* checkSourceMutation(tx, options.tables, operation, {
        ...context,
        requirePreparedSource: context.kind !== "resume",
      });
      const admitted = yield* stagePurchaseAction(tx, options.tables, operation, {
        pendingKind: "createSchedule",
        pendingTargetId: null,
        pendingSourcePhase: null,
      });
      return { request: admitted, send: true };
    }),
  );
});

const advanceClearance = Effect.fnUntraced(function* (
  options: Pick<Options, "db" | "tables" | "operationId">,
  phase: PaidClearancePhase,
) {
  yield* transaction(options, (tx) =>
    Effect.gen(function* () {
      const { operation, request } = yield* readOpenPurchaseAction(
        tx,
        options.tables,
        options.operationId,
      );
      if (clearanceReached(operation, phase)) return;
      if (request)
        return yield* Effect.fail(paidTransitionError("An active action blocks clearance."));
      yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
        clearancePhase: phase,
      });
    }),
  );
});

// Confirmation stages native correlation only. Operations own proof of execution.
export const acceptScheduleResult = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: Pick<Options, "tables" | "operationId">,
  original: RequestStep,
  scheduleId: string,
) {
  if (original.step !== "createSchedule" && original.step !== "updateSchedule")
    return yield* Effect.fail(paidTransitionError("This is not a schedule action."));
  const current = yield* readPurchaseActionOwner(tx, options.tables, options.operationId);
  if (
    current.operation.originalScheduleId === scheduleId &&
    (original.step === "createSchedule"
      ? current.operation.scheduleCreated
      : current.operation.scheduleUpdated)
  )
    return;
  const { operation, request } = yield* readPurchaseActionResult(
    tx,
    options.tables,
    options.operationId,
    original,
  );
  const correlation = yield* Effect.try({
    try: () => verifiedPaidRequestCorrelation(operation, request, scheduleId),
    catch: () => paidTransitionError("The original schedule result conflicts."),
  });
  yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
    ...correlation,
    ...clearPurchaseAction,
  });
});

// @lat: [[subscriptions#Scheduled activation]]
// Commands and notifications accept execution and confirmed intent together.
// The caller fences its verified provider facts and source observation.
export const acceptScheduledFuture = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operationId: string,
  verified: {
    readonly scheduleId: string;
    readonly boundary: number;
    readonly verifiedAt: Date;
    readonly request?: RequestStep | undefined;
  },
) {
  if (verified.request)
    yield* acceptScheduleResult(tx, { tables, operationId }, verified.request, verified.scheduleId);
  const current = yield* readPaidPurchase(tx, tables, operationId);
  if (
    current.kind !== "schedule" ||
    !current.operation.scheduleUpdated ||
    current.operation.pendingKind !== null ||
    current.operation.originalScheduleId !== verified.scheduleId ||
    current.fact.boundary !== verified.boundary
  )
    return yield* Effect.fail(paidTransitionError("The original schedule update is unconfirmed."));
  const prior = yield* readFuturePurchases(tx, tables, current.operation);
  const completion = yield* completePurchase(tx, tables, operationId, {
    now: yield* DateTime.nowAsDate,
    providerFacts: makePurchaseFacts(tables),
    evidence: {
      kind: "futureTerms",
      customerRowId: current.operation.customerId,
      planVersionId: current.target.id,
      sourceAssignmentId: current.source.id,
      verifiedAt: verified.verifiedAt,
      scheduledFor: new Date(verified.boundary * 1000),
      replacedPurchases: prior.map((row) => ({ purchaseId: row.id })),
      retainedScheduleUpdate: true,
    },
  });
  for (const row of prior)
    yield* tx.update(tables.synza_stripe_subscription, row.stripeId, retireAcceptedAction(row));
  yield* tx.update(tables.synza_stripe_subscription, current.operation.stripeId, {
    ...retireAcceptedAction({ ...current.operation, outcome: "scheduled" }),
    subscriptionScheduleId: verified.scheduleId,
  });
  return completion;
});

const acceptCancellation = Effect.fnUntraced(function* (
  options: Pick<Options, "db" | "tables" | "operationId">,
  original: RequestStep,
  subscriptionId: string,
) {
  yield* transaction(options, (tx) =>
    Effect.gen(function* () {
      const current = yield* readPurchaseActionOwner(tx, options.tables, options.operationId);
      if (
        current.operation.sourceCancellationConfirmed &&
        current.operation.sourceSubscriptionId === subscriptionId
      )
        return;
      const { operation, request } = yield* readPurchaseActionResult(
        tx,
        options.tables,
        options.operationId,
        original,
      );
      const correlation = yield* Effect.try({
        try: () => verifiedPaidRequestCorrelation(operation, request, subscriptionId),
        catch: () => paidTransitionError("The original cancellation result conflicts."),
      });
      yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
        ...correlation,
        ...clearPurchaseAction,
      });
    }),
  );
});

export const stageFutureClearance = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  options: {
    readonly operationId: string;
    readonly original: RequestStep;
    readonly clearance: PaidTransitionClearance;
    readonly observation: SourceObservation;
    readonly releaseProof?:
      | {
          readonly schedule: Stripe.SubscriptionSchedule;
          readonly sourcePriceId: string;
        }
      | undefined;
  },
) {
  const { original, clearance, observation, releaseProof } = options;
  const current = yield* readPurchaseActionOwner(tx, tables, options.operationId);
  const phase = clearance.kind === "scheduleReleased" ? "scheduleReleased" : "cancellationCleared";
  if (clearanceReached(current.operation, phase)) {
    return {
      changed: false,
      customerId: current.customer.customerId,
      observation: yield* readAssignmentObservation(tx, tables, observation.identity),
    };
  }
  const { operation, customer } = yield* readPurchaseActionResult(
    tx,
    tables,
    options.operationId,
    original,
  );
  yield* Effect.try({
    try: () => {
      requireEvidence(
        clearance.kind === "scheduleReleased"
          ? original.step === "releaseSchedule" &&
              original.targetResourceId === clearance.scheduleId
          : original.step === "clearCancellation" &&
              original.targetResourceId === clearance.subscriptionId &&
              clearance.subscriptionId === operation.sourceSubscriptionId,
        "The clearance differs from its original action.",
      );
    },
    catch: (error) =>
      error instanceof SynzaError ? error : paidTransitionError("Clearance evidence is invalid."),
  });
  return yield* stageConfirmedFutureClearance(tx, tables, {
    operation,
    customer,
    clearance,
    observation,
    releaseProof,
  });
});

// @lat: [[stripeExecution#Subscription change coordination#Upgrade request execution]]
// Same-key upgrade callers share immutable request inputs, not sender ownership.
export const stageUpgradeFutureClearance = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  options: {
    readonly operationId: string;
    readonly original: RequestStep;
    readonly clearance: PaidTransitionClearance;
    readonly observation: SourceObservation;
    readonly releaseProof?:
      | { readonly schedule: Stripe.SubscriptionSchedule; readonly sourcePriceId: string }
      | undefined;
  },
) {
  const { operation, request, customer } = yield* readOpenPurchaseAction(
    tx,
    tables,
    options.operationId,
  );
  if (
    !request ||
    !samePurchaseAction(request, options.original) ||
    (options.clearance.kind === "scheduleReleased"
      ? request.step !== "releaseSchedule" ||
        request.targetResourceId !== options.clearance.scheduleId
      : request.step !== "clearCancellation" ||
        request.targetResourceId !== options.clearance.subscriptionId)
  )
    return yield* Effect.fail(paidTransitionError("The original upgrade clearance changed."));
  return yield* stageConfirmedFutureClearance(tx, tables, { ...options, operation, customer });
});

const stageConfirmedFutureClearance = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  options: {
    readonly operation: Effect.Success<ReturnType<typeof readOpenPurchaseAction>>["operation"];
    readonly customer: Effect.Success<ReturnType<typeof readOpenPurchaseAction>>["customer"];
    readonly clearance: PaidTransitionClearance;
    readonly observation: SourceObservation;
    readonly releaseProof?:
      | { readonly schedule: Stripe.SubscriptionSchedule; readonly sourcePriceId: string }
      | undefined;
  },
) {
  const { operation, customer, clearance, observation, releaseProof } = options;
  if (clearance.kind === "scheduleReleased") {
    if (
      !releaseProof ||
      !operation.sourceSubscriptionId ||
      !operation.stripeCustomerId ||
      operation.livemode === null
    )
      return yield* Effect.fail(
        paidTransitionError("The released schedule source is unavailable."),
      );
    yield* Effect.try({
      try: () =>
        verifyScheduleRelease(releaseProof.schedule, {
          scheduleId: clearance.scheduleId,
          sourceSubscriptionId: operation.sourceSubscriptionId!,
          stripeCustomerId: operation.stripeCustomerId!,
          livemode: operation.livemode!,
        }),
      catch: () => paidTransitionError("The original schedule release is not confirmed."),
    });
  }
  const { source, owner, applied } = yield* readPurchaseSource(tx, tables, operation);
  if (releaseProof && releaseProof.sourcePriceId !== applied.priceId)
    return yield* Effect.fail(paidTransitionError("The released source Price differs."));
  const currentObservation = yield* Effect.try({
    try: () => {
      const current = resolveAssignmentObservation(observation.identity, {
        assignment: source,
        owners: [owner],
      });
      assertAssignmentObservation(observation, current);
      return current;
    },
    catch: () =>
      new SynzaError({
        code: "CONFLICT",
        message: "Subscription observation preparation changed.",
      }),
  });
  const candidates = (yield* readFuturePurchases(tx, tables, operation)).filter((row) =>
    clearance.kind === "scheduleReleased"
      ? row.originalScheduleId === clearance.scheduleId
      : row.sourceSubscriptionId === clearance.subscriptionId && row.originalScheduleId === null,
  );
  if (clearance.kind === "scheduleReleased") {
    const now = yield* DateTime.nowAsDate;
    for (const future of candidates) {
      const mappings = yield* tx.all(
        tables.synza_stripe_product.where({ planVersionId: future.planVersionId }),
      );
      const versions = yield* tx.all(tables.synza_products.where({ id: future.planVersionId }));
      yield* Effect.try({
        try: () => {
          const source = readPreparedSource(future, true);
          const target = versions[0];
          const mapping = mappings[0];
          const schedule = releaseProof!.schedule;
          const closedAt = schedule.released_at;
          const expectedEnd = target?.billingInterval
            ? scheduledPeriodEnd(source.boundary, target.billingInterval)
            : undefined;
          requireEvidence(
            closedAt !== null &&
              Number.isSafeInteger(closedAt) &&
              closedAt >= source.periodStartsAt &&
              closedAt < source.boundary &&
              closedAt * 1000 <= now.getTime() &&
              mappings.length === 1 &&
              mapping?.stripePriceId &&
              versions.length === 1 &&
              target?.billingInterval &&
              expectedEnd !== undefined &&
              schedule.phases.length === 2 &&
              schedule.phases[0]?.start_date === source.periodStartsAt &&
              schedule.phases[0].end_date === source.boundary &&
              schedule.phases[0].items.length === 1 &&
              resourceId(schedule.phases[0].items[0]?.price) === releaseProof!.sourcePriceId &&
              schedule.phases[0].items[0]?.quantity === 1 &&
              matchesScheduledTargetPhase(
                schedule.phases[1],
                source.boundary,
                expectedEnd,
                mapping.stripePriceId,
              ),
            "Schedule release does not establish target nonapplication.",
          );
        },
        catch: () =>
          paidTransitionError("Schedule release does not establish target nonapplication."),
      });
    }
  }
  const changed = yield* clearLocalFuture(
    tx,
    tables,
    operation,
    clearance,
    candidates,
    currentObservation,
  );
  const phase = clearance.kind === "scheduleReleased" ? "scheduleReleased" : "cancellationCleared";
  yield* tx.update(tables.synza_stripe_subscription, operation.stripeId, {
    ...clearPurchaseAction,
    ...(!clearanceReached(operation, phase) ? { clearancePhase: phase } : {}),
  });
  // This value advances only after the enclosing acceptance succeeds.
  return {
    changed,
    customerId: customer.customerId,
    observation: yield* readAssignmentObservation(tx, tables, observation.identity),
  };
});

const acceptFutureClearance = Effect.fnUntraced(function* (
  options: Pick<Options, "db" | "tables" | "operationId" | "recordClearance">,
  original: RequestStep,
  clearance: PaidTransitionClearance,
  observation: SourceObservation,
  releaseProof?: { readonly schedule: Stripe.SubscriptionSchedule; readonly sourcePriceId: string },
) {
  const accepted = yield* transaction(options, (tx) =>
    stageFutureClearance(tx, options.tables, {
      operationId: options.operationId,
      original,
      clearance,
      observation,
      releaseProof,
    }),
  );
  if (accepted.changed) options.recordClearance?.(accepted.customerId);
  return accepted.observation;
});

function requireEvidence(condition: unknown, message: string): asserts condition {
  if (!condition) throw paidTransitionError(message);
}

export function verifyScheduleRelease(
  schedule: Stripe.SubscriptionSchedule,
  expected: {
    readonly scheduleId: string;
    readonly sourceSubscriptionId: string;
    readonly stripeCustomerId: string;
    readonly livemode: boolean;
  },
): void {
  requireEvidence(
    schedule.id === expected.scheduleId &&
      schedule.livemode === expected.livemode &&
      resourceId(schedule.customer) === expected.stripeCustomerId &&
      schedule.status === "released" &&
      resourceId(schedule.released_subscription) === expected.sourceSubscriptionId &&
      schedule.subscription === null,
    "The original schedule release is not confirmed.",
  );
}

export function verifyCancellationCleared(
  subscription: Stripe.Subscription,
  expected: {
    readonly sourceSubscriptionId: string;
    readonly stripeCustomerId: string;
    readonly livemode: boolean;
  },
): void {
  requireEvidence(
    subscription.id === expected.sourceSubscriptionId &&
      resourceId(subscription.customer) === expected.stripeCustomerId &&
      subscription.livemode === expected.livemode &&
      subscription.collection_method === "charge_automatically" &&
      subscription.status !== "canceled" &&
      subscription.schedule === null &&
      !subscription.cancel_at_period_end &&
      subscription.cancel_at === null,
    "The original cancellation setting is not confirmed.",
  );
}

// @lat: [[stripeExecution#Subscription change coordination]]
// Capture only before the first update. Reentry reads the retained encoding.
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

const sourceMetadata = Schema.Record(Schema.String, Schema.String);
const sourceDiscount = Schema.Union([
  Schema.Struct({ discount: Schema.NonEmptyString }),
  Schema.Struct({ promotion_code: Schema.NonEmptyString }),
  Schema.Struct({ coupon: Schema.NonEmptyString }),
]);
const storedSourcePhase = Schema.decodeUnknownExit(
  Schema.Struct({
    start_date: Schema.Int,
    end_date: Schema.Int,
    items: Schema.Tuple([
      Schema.Struct({
        price: Schema.NonEmptyString,
        quantity: Schema.Literal(1),
        metadata: Schema.optionalKey(sourceMetadata),
        tax_rates: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
        discounts: Schema.optionalKey(Schema.Array(sourceDiscount)),
      }),
    ]),
    metadata: sourceMetadata,
    proration_behavior: Schema.Literal("none"),
    currency: Schema.optionalKey(Schema.NonEmptyString),
    collection_method: Schema.optionalKey(
      Schema.Literals(["charge_automatically", "send_invoice"]),
    ),
    default_payment_method: Schema.optionalKey(Schema.NonEmptyString),
    default_tax_rates: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    description: Schema.optionalKey(Schema.String),
    discounts: Schema.optionalKey(Schema.Array(sourceDiscount)),
    billing_cycle_anchor: Schema.optionalKey(Schema.Literals(["automatic", "phase_start"])),
    automatic_tax: Schema.optionalKey(
      Schema.Struct({
        enabled: Schema.Boolean,
        liability: Schema.optionalKey(
          Schema.Struct({
            type: Schema.Literals(["account", "self"]),
            account: Schema.optionalKey(Schema.NonEmptyString),
          }),
        ),
      }),
    ),
  }),
);

// @lat: [[stripeSchema#Stripe tables#Retained request context]]
// Validate the persisted variable input without stripping fields or recapturing
// mutable provider settings. Typed request construction stays with scheduling.
export const admitScheduleUpdate = Effect.fnUntraced(function* (
  options: Pick<Options, "db" | "tables" | "operationId">,
  context: PaidTransitionContext,
  schedule: Stripe.SubscriptionSchedule,
) {
  return yield* transaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readOpenPurchaseAction(tx, options.tables, options.operationId);
      const { operation } = state;
      let request = state.request;
      const send = request === undefined;
      if (request) {
        if (request.step !== "updateSchedule" || request.targetResourceId !== schedule.id)
          return yield* Effect.fail(
            paidTransitionError("An earlier action requires reconciliation."),
          );
      } else {
        if (
          operation.scheduleUpdated ||
          (operation.originalScheduleId !== null && operation.originalScheduleId !== schedule.id)
        )
          return yield* Effect.fail(paidTransitionError("The original schedule conflicts."));
        yield* checkSourceMutation(tx, options.tables, operation, {
          ...context,
          requirePreparedSource: context.kind !== "resume",
        });
      }
      const versions = yield* tx.all(
        options.tables.synza_products.where({ id: operation.planVersionId }),
      );
      const mappings = yield* tx.all(
        options.tables.synza_stripe_product.where({ planVersionId: operation.planVersionId }),
      );
      const version = versions[0];
      const mapping = mappings[0];
      if (
        versions.length !== 1 ||
        !version ||
        mappings.length !== 1 ||
        !mapping?.mappingVerifiedAt ||
        !mapping.stripePriceId ||
        !mapping.stripeProductId ||
        mapping.publicationScope !== `${context.accountId}:${context.livemode}` ||
        mapping.stripePriceId !== context.targetPriceId ||
        version.billingInterval !== context.targetInterval ||
        !context.targetInterval
      )
        return yield* Effect.fail(
          paidTransitionError("The exact scheduled target mapping is unavailable."),
        );
      const phase = send
        ? yield* Effect.try({
            try: () => captureScheduleSourcePhase(schedule, context),
            catch: (error) =>
              error instanceof SynzaError
                ? error
                : paidTransitionError("The source phase is invalid."),
          })
        : operation.pendingSourcePhase;
      if (Exit.isFailure(storedSourcePhase(phase, { onExcessProperty: "error" })))
        return yield* Effect.fail(
          paidTransitionError("The frozen schedule source phase is invalid."),
        );
      const frozen = phase as Stripe.SubscriptionScheduleUpdateParams.Phase;
      if (
        frozen.end_date !== context.boundary ||
        typeof frozen.start_date !== "number" ||
        frozen.start_date >= context.boundary! ||
        frozen.items.length !== 1 ||
        frozen.items[0]?.price !== context.sourcePriceId
      )
        return yield* Effect.fail(paidTransitionError("The frozen source phase differs."));
      if (!request) {
        const storedPhase = yield* Schema.decodeUnknownEffect(
          Schema.Record(Schema.String, Schema.MutableJson),
        )(phase).pipe(Effect.mapError(() => paidTransitionError("The source phase is not JSON.")));
        yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
          originalScheduleId: schedule.id,
        });
        request = yield* stagePurchaseAction(
          tx,
          options.tables,
          { ...operation, originalScheduleId: schedule.id },
          {
            pendingKind: "updateSchedule",
            pendingTargetId: null,
            pendingSourcePhase: storedPhase,
          },
        );
      }
      const metadata = transitionMetadata(context, request);
      const parameters = {
        end_behavior: "release",
        proration_behavior: "none",
        metadata,
        phases: [
          frozen,
          {
            start_date: context.boundary!,
            duration: { interval: context.targetInterval, interval_count: 1 },
            items: [{ price: mapping.stripePriceId, quantity: 1 }],
            metadata,
            proration_behavior: "none",
            billing_cycle_anchor: "phase_start",
            collection_method: "charge_automatically",
          },
        ],
      } satisfies Stripe.SubscriptionScheduleUpdateParams;
      return { request, send, parameters };
    }),
  );
});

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
  context: PaidTransitionContext & {
    readonly kind: Exclude<PaidTransitionContext["kind"], "crossCurrencyCancellation">;
  },
  initialObservation: SourceObservation,
) {
  let observation = initialObservation;
  const retained = yield* readFutureAction(options);
  // @lat: [[subscriptions#Conflicting and future changes]]
  // A later cycle or external Plan edit must not hide already confirmed cleanup.
  // Reconcile only the original step here; no provider write is allowed before
  // the fresh source prerequisites below have passed.
  const retainedRelease =
    retained.request?.step === "releaseSchedule" ? retained.request : undefined;
  if (retainedRelease?.targetResourceId) {
    observation = yield* releaseSchedule(
      options,
      context,
      retainedRelease.targetResourceId,
      observation,
      true,
    );
  }
  const retainedClear =
    retained.request?.step === "clearCancellation" ? retained.request : undefined;
  if (retainedClear) {
    observation = (yield* clearCancellation(options, context, observation, true)).observation;
  }
  let subscription = yield* loadSubscription(options, context);
  yield* Effect.try({
    try: () => sourceItem(subscription, context),
    catch: (error) =>
      error instanceof SynzaError ? error : paidTransitionError("Source terms are invalid."),
  });
  const current = yield* readFutureAction(options);
  if (
    (context.kind !== "schedule" &&
      clearanceReached(current.operation, "scheduleReleased") &&
      subscription.schedule !== null) ||
    (clearanceReached(current.operation, "cancellationCleared") &&
      (subscription.cancel_at_period_end || subscription.cancel_at !== null))
  )
    return yield* Effect.fail(
      paidTransitionError("Later future intent conflicts with completed clearance."),
    );
  if (context.kind === "schedule") {
    if (subscription.cancel_at_period_end || subscription.cancel_at !== null) {
      // Clear cancellation before attaching a schedule. This is a separate,
      // confirmed step, not a competing update while a schedule is attached.
      if (subscription.schedule !== null) {
        return yield* Effect.fail(
          paidTransitionError("A schedule and independent cancellation require reconciliation."),
        );
      }
      const cleared = yield* clearCancellation(options, context, observation);
      subscription = cleared.subscription;
      observation = cleared.observation;
    }
    return { ...(yield* scheduleChange(options, context, subscription)), observation };
  }
  const currentAction = current.request;
  const release = currentAction?.step === "releaseSchedule" ? currentAction : undefined;
  const scheduleId = release?.targetResourceId ?? resourceId(subscription.schedule);
  if (scheduleId) {
    observation = yield* releaseSchedule(options, context, scheduleId, observation);
    subscription = yield* loadSubscription(options, context);
    if (subscription.schedule !== null) {
      return yield* Effect.fail(
        paidTransitionError("Schedule release did not clear the source schedule."),
      );
    }
  }
  if (!scheduleId) yield* advanceClearance(options, "scheduleReleased");
  if (context.kind === "free")
    return { ...(yield* setPeriodEndCancellation(options, context, subscription)), observation };
  const clear = currentAction?.step === "clearCancellation" ? currentAction : undefined;
  if (clear || subscription.cancel_at_period_end || subscription.cancel_at !== null) {
    const cleared = yield* clearCancellation(options, context, observation);
    subscription = cleared.subscription;
    observation = cleared.observation;
  }
  if (
    subscription.schedule !== null ||
    subscription.cancel_at_period_end ||
    subscription.cancel_at !== null
  ) {
    return yield* Effect.fail(paidTransitionError("Resume clearance is not confirmed."));
  }
  if (!(yield* readFutureAction(options)).request)
    yield* advanceClearance(options, "cancellationCleared");
  yield* Effect.try({
    try: () => sourceItem(subscription, context),
    catch: () => paidTransitionError("Confirmed source terms are invalid."),
  });
  return {
    kind: "resume" as const,
    subscription,
    observation,
  };
});

// @lat: [[subscriptions#Cross-currency replacement]]
// Target evidence gates this separate mutation. It never runs future clearance.
export const cancelCrossCurrencySource = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext & { readonly kind: "crossCurrencyCancellation" },
) {
  const retained = yield* readFutureAction(options);
  if (retained.request && retained.request.step !== "cancelAtPeriodEnd")
    return yield* Effect.fail(
      paidTransitionError("The original source cancellation is unavailable."),
    );
  const original = retained.request;
  const subscription = yield* readStripe(() =>
    options.stripe.subscriptions.retrieve(context.sourceSubscriptionId, {}, stripeRequestOptions),
  );
  if (
    subscription.status === "canceled" &&
    (original || retained.operation.sourceCancellationConfirmed)
  )
    return yield* recoverClosedCrossCurrencySource(options, context, original, subscription);
  yield* Effect.try({
    try: () => sourceItem(subscription, context),
    catch: () => paidTransitionError("The source cancellation terms changed."),
  });
  if (
    subscription.schedule !== null ||
    subscription.pending_update !== null ||
    ((subscription.cancel_at_period_end || subscription.cancel_at !== null) &&
      !original &&
      !retained.operation.sourceCancellationConfirmed)
  )
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Source future work conflicts with currency replacement.",
      }),
    );
  return yield* setPeriodEndCancellation(options, context, subscription);
});

// Check independent destination and action bindings, not rebuilt wire constants.
const validateRequest = Effect.fnUntraced(function* (
  request: PurchaseActionIdentity,
  context: PaidTransitionContext,
  step: PaidTransitionStep,
) {
  if (
    request.accountId !== context.accountId ||
    request.livemode !== context.livemode ||
    request.step !== step ||
    request.requestId !== purchaseActionRequestId({ id: context.operationId }, step) ||
    !request.firstAttemptAt
  )
    return yield* Effect.fail(
      paidTransitionError("The retained paid request identity is invalid."),
    );
});

const sendOriginal = Effect.fnUntraced(function* <A>(
  options: Options,
  context: PaidTransitionContext,
  step: PaidTransitionStep,
  request: RequestStep,
  send: (stripe: Stripe) => Promise<A>,
) {
  yield* validateRequest(request, context, step);
  const now = yield* DateTime.nowAsDate;
  if (context.boundary !== undefined && now.getTime() >= context.boundary * 1000)
    return yield* Effect.fail(paidTransitionError("The original source boundary has passed."));
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig, {
    ...request,
    validUntil: context.boundary === undefined ? undefined : new Date(context.boundary * 1000),
  });
  return yield* readStripe(() => send(stripe));
});

const releaseSchedule = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
  scheduleId: string,
  observation: SourceObservation,
  reconcileOnly = false,
) {
  const prepared = yield* admitScheduleRelease(options, context, scheduleId);
  const request = prepared.request;
  yield* validateRequest(request, context, "releaseSchedule");
  const send = (client: Stripe) =>
    client.subscriptionSchedules.release(
      scheduleId,
      { preserve_cancel_date: true },
      {
        ...stripeRequestOptions,
        idempotencyKey: request.requestId,
      },
    );
  if (reconcileOnly && prepared.send) {
    return yield* Effect.fail(
      paidTransitionError("The original schedule release request is unavailable."),
    );
  }
  const schedule = yield* sendOriginal(options, context, "releaseSchedule", request, send);
  yield* Effect.try({
    try: () => verifyScheduleRelease(schedule, { ...context, scheduleId }),
    catch: () => paidTransitionError("The original schedule release is not confirmed."),
  });
  const subscription = yield* loadSubscription(options, context);
  yield* Effect.try({
    try: () => {
      requireEvidence(subscription.schedule === null, "The released source still has a schedule.");
    },
    catch: () => paidTransitionError("Released source terms are not confirmed."),
  });
  return yield* acceptFutureClearance(
    options,
    request,
    { kind: "scheduleReleased", scheduleId },
    observation,
    { schedule, sourcePriceId: context.sourcePriceId },
  );
});

const clearCancellation = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
  observation: SourceObservation,
  reconcileOnly = false,
) {
  const prepared = yield* admitCancellation(options, context, false);
  return yield* cancellationStep(options, context, prepared, false, reconcileOnly, observation);
});

const setPeriodEndCancellation = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
  subscription: Stripe.Subscription,
) {
  requireEvidence(context.boundary !== undefined, "Cancellation requires its original boundary.");
  if (subscription.schedule !== null)
    return yield* Effect.fail(paidTransitionError("Cancellation still has an attached schedule."));
  const checkpoint = yield* readFutureAction(options);
  if (!checkpoint.request && checkpoint.operation.sourceCancellationConfirmed) {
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
  const prepared = yield* admitCancellation(options, context, true);
  const { subscription: confirmed } = yield* cancellationStep(options, context, prepared, true);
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
  request: PurchaseActionIdentity | undefined,
  subscription: Stripe.Subscription,
): Effect.fn.Return<
  Extract<PaidTransitionResult, { kind: "crossCurrencyCancellation" }>,
  SynzaError
> {
  requireEvidence(context.boundary !== undefined, "Source closure requires its original boundary.");
  const boundary = context.boundary;
  if (request) yield* validateRequest(request, context, "cancelAtPeriodEnd");
  const checkpoint = yield* readFutureAction(options);
  // @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
  // Exact closure can follow another request; it cannot confirm this action.
  if (!checkpoint.operation.sourceCancellationConfirmed)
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
  observation?: SourceObservation,
) {
  const { request } = prepared;
  const step = cancel ? "cancelAtPeriodEnd" : "clearCancellation";
  yield* validateRequest(request, context, step);
  if (reconcileOnly && prepared.send) {
    return yield* Effect.fail(
      paidTransitionError("The original cancellation clearance request is unavailable."),
    );
  }
  const send = (client: Stripe) =>
    client.subscriptions.update(
      context.sourceSubscriptionId,
      {
        cancel_at_period_end: cancel,
        metadata: transitionMetadata(context, request),
      },
      {
        ...stripeRequestOptions,
        idempotencyKey: request.requestId,
      },
    );
  const result = yield* sendOriginal(options, context, step, request, send);
  // A cached response proves this execution, not current mutable intent.
  const subscription = yield* loadSubscription(options, context);
  const matches = (value: Stripe.Subscription) =>
    value.schedule === null &&
    value.cancel_at_period_end === cancel &&
    (cancel ? value.cancel_at === context.boundary : value.cancel_at === null);
  // @lat: [[subscriptions#Cross-currency replacement]]
  // A different cancellation boundary cannot authorize overwriting external work.
  if (
    context.kind === "crossCurrencyCancellation" &&
    (subscription.cancel_at_period_end || subscription.cancel_at !== null) &&
    !matches(subscription)
  )
    return yield* Effect.fail(
      paidTransitionError("The source cancellation belongs to another request."),
    );
  yield* Effect.try({
    try: () => {
      verifySubscription(result, context);
      requireEvidence(matches(result), "The original cancellation result differs.");
      verifySubscription(subscription, context);
      if (cancel) sourceItem(subscription, context);
      else verifyCancellationCleared(subscription, context);
      requireEvidence(matches(subscription), "The original cancellation setting is not confirmed.");
    },
    catch: (error) =>
      error instanceof SynzaError
        ? error
        : paidTransitionError("Cancellation evidence is invalid."),
  });
  if (cancel) {
    yield* acceptCancellation(options, request, subscription.id);
    return { subscription, observation: observation! };
  }
  if (!observation)
    return yield* Effect.fail(paidTransitionError("Clearance has no observation fence."));
  const next = yield* acceptFutureClearance(
    options,
    request,
    { kind: "cancellationCleared", subscriptionId: context.sourceSubscriptionId },
    observation,
  );
  return { subscription, observation: next };
});

const scheduleChange = Effect.fnUntraced(function* (
  options: Options,
  context: PaidTransitionContext,
  subscription: Stripe.Subscription,
): Effect.fn.Return<Extract<PaidTransitionResult, { kind: "schedule" }>, SynzaError> {
  requireEvidence(context.boundary !== undefined, "Scheduling requires its original boundary.");
  if (!context.targetPriceId || !context.targetInterval)
    return yield* Effect.fail(paidTransitionError("The scheduled target mapping is missing."));
  const retained = yield* readFutureAction(options);
  const update = retained.request?.step === "updateSchedule" ? retained.request : undefined;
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
    const prepared = yield* admitScheduleCreation(options, context);
    const request = prepared.request;
    yield* validateRequest(request, context, "createSchedule");
    const send = (client: Stripe) =>
      client.subscriptionSchedules.create(
        { from_subscription: context.sourceSubscriptionId },
        {
          ...stripeRequestOptions,
          idempotencyKey: request.requestId,
        },
      );
    const created = yield* sendOriginal(options, context, "createSchedule", request, send);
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
    yield* transaction(options, (tx) => acceptScheduleResult(tx, options, request, scheduleId!));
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
  if (!update && retained.operation.scheduleUpdated) {
    if (!matchesSchedule(schedule, context, { targetResourceId: scheduleId }))
      return yield* Effect.fail(
        paidTransitionError("The accepted scheduled target no longer matches."),
      );
    return { kind: "schedule", subscription, schedule, boundary: context.boundary };
  }
  const prepared = yield* admitScheduleUpdate(options, context, schedule);
  const { request } = prepared;
  yield* validateRequest(request, context, "updateSchedule");
  const send = (client: Stripe) =>
    client.subscriptionSchedules.update(scheduleId, prepared.parameters, {
      ...stripeRequestOptions,
      idempotencyKey: request.requestId,
    });
  const result = yield* sendOriginal(options, context, "updateSchedule", request, send);
  const confirmed = yield* readStripe(() =>
    options.stripe.subscriptionSchedules.retrieve(scheduleId, {}, stripeRequestOptions),
  );
  if (!matchesSchedule(result, context, request) || !matchesSchedule(confirmed, context, request))
    return yield* Effect.fail(
      paidTransitionError("The original scheduled target is not confirmed."),
    );
  return {
    kind: "schedule",
    subscription,
    schedule: confirmed,
    boundary: context.boundary,
    request,
  };
});

function matchesSchedule(
  schedule: Stripe.SubscriptionSchedule,
  context: PaidTransitionContext,
  request: Pick<RequestStep, "targetResourceId">,
) {
  if (context.boundary === undefined) return false;
  const boundary = context.boundary;
  if (!context.targetInterval || !context.targetPriceId) return false;
  const expectedEnd = scheduledPeriodEnd(boundary, context.targetInterval);
  if (expectedEnd === undefined) return false;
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
    matchesScheduledTargetPhase(target, boundary, expectedEnd, context.targetPriceId) &&
    (target.collection_method ?? schedule.default_settings?.collection_method) ===
      "charge_automatically" &&
    target.proration_behavior === "none" &&
    target.billing_cycle_anchor === "phase_start"
  );
}

// @lat: [[subscriptions#Conflicting and future changes]]
// Future intent executes before its local acceptance. Upgrade owns its separate
// coordination and reuses transaction-local clearance acceptance.
export const continuePaidPurchase = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  operationId: string,
) {
  let clearanceCustomerId: string | undefined;
  const execution = Effect.gen(function* () {
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    const captured = yield* preparePaidPurchase(options, stripe, operationId);
    if (captured.kind !== "resume" && captured.kind !== "schedule" && captured.kind !== "free")
      return yield* Effect.fail(
        paidTransitionError("This operation does not change future intent."),
      );
    const observation = yield* transaction(options, (tx) =>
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
    const context = {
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
    } satisfies PaidTransitionContext;
    const facts = yield* continuePaidTransition(
      {
        ...options,
        stripe,
        operationId,
        recordClearance: (customerId) => {
          clearanceCustomerId = customerId;
        },
      },
      context,
      observation,
    );
    const item = facts.subscription.items.data[0];
    if (
      facts.subscription.items.has_more ||
      facts.subscription.items.data.length !== 1 ||
      item?.id !== context.sourceItemId ||
      item.price.id !== context.sourcePriceId ||
      item.quantity !== 1 ||
      (facts.kind !== "resume" && item.current_period_end !== context.boundary)
    )
      return yield* Effect.fail(
        paidTransitionError("Confirmed source terms differ from the captured purchase."),
      );
    return yield* transaction(options, (tx) =>
      Effect.gen(function* () {
        const owner = yield* readPurchaseActionOwner(tx, options.tables, operationId);
        if (owner.operation.outcome === "accepted" || owner.operation.outcome === "scheduled") {
          return {
            changed: false,
            result: {
              status: owner.operation.outcome,
              paymentUrl: null,
              requiredAction: null,
            } satisfies SubscribeResult,
          };
        }
        const current = yield* readPaidPurchase(tx, options.tables, operationId);
        yield* checkAssignmentObservation(tx, options.tables, facts.observation);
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
        )
          return yield* Effect.fail(paidTransitionError("The captured source evidence changed."));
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
            providerFacts: makePurchaseFacts(options.tables),
            evidence: { ...identity, kind: "sourceCurrent" },
          });
        } else if (facts.kind === "schedule") {
          completion = yield* acceptScheduledFuture(tx, options.tables, operationId, {
            scheduleId: facts.schedule.id,
            boundary: facts.boundary,
            verifiedAt: now,
            request: facts.request,
          });
        } else if (facts.kind === "free") {
          const prior = yield* readFuturePurchases(tx, options.tables, current.operation);
          const replacedPurchases = prior.map((row) => ({ purchaseId: row.id }));
          completion = yield* completePurchase(tx, options.tables, operationId, {
            now,
            providerFacts: makePurchaseFacts(options.tables),
            evidence: {
              ...identity,
              kind: "futureTerms",
              scheduledFor: new Date(facts.boundary * 1000),
              replacedPurchases,
            },
          });
          for (const row of prior)
            yield* tx.update(
              options.tables.synza_stripe_subscription,
              row.stripeId,
              retireAcceptedAction(row),
            );
        } else
          return yield* Effect.fail(paidTransitionError("Financial acceptance is unavailable."));
        const status = facts.kind === "resume" ? "accepted" : "scheduled";
        if (facts.kind !== "schedule")
          yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
            ...retireAcceptedAction({ ...current.operation, outcome: status }),
            subscriptionScheduleId: null,
          });
        yield* acceptAssignmentObservation(tx, options.tables, observation.identity, {
          cancelAtPeriodEnd: facts.kind === "free",
          appliedTerms: {
            subscriptionItemId: context.sourceItemId,
            priceId: context.sourcePriceId,
          },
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
          changed: facts.kind !== "resume" && completion.changed,
          result: { status, paymentUrl: null, requiredAction: null } satisfies SubscribeResult,
        };
      }),
    );
  });
  return yield* execution.pipe(
    Effect.catch((error) =>
      transaction(options, (tx) =>
        Effect.gen(function* () {
          const { operation } = yield* readPurchaseActionOwner(tx, options.tables, operationId);
          if (operation.outcome !== "accepted" && operation.outcome !== "scheduled")
            return yield* Effect.fail(error);
          return {
            changed: false,
            result: {
              status: operation.outcome,
              paymentUrl: null,
              requiredAction: null,
            } satisfies SubscribeResult,
          };
        }),
      ),
    ),
    Effect.map((outcome) => ({
      ...outcome,
      changed: outcome.changed || clearanceCustomerId !== undefined,
    })),
    // @lat: [[appEvents#Dispatch and failures]]
    // Required continuation runs before optional notification, including when
    // a later step fails after independently accepted cleanup.
    Effect.onError(() =>
      clearanceCustomerId !== undefined
        ? notifySubscriptionChange(
            { ...options, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
            clearanceCustomerId,
          )
        : Effect.void,
    ),
  );
});
