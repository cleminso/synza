/* Edit an owned Schedule and verify its commercial phase against the bound Subscription. */
import { DateTime, Effect, Option, Redacted } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptChange,
  billingTransaction,
  reserveChange,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "synza/provider";
import type { ChangeProvider, ChangeRequest, StartTerms } from "synza/provider";

import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";
import { options, stripeError } from "#setup/protocol.ts";
import { id, read, validId } from "#setup/read.ts";

import {
  bindingFor,
  changeTerms,
  checkBinding,
  checkStartInvoice,
  detachedSchedule,
  itemPeriod,
  mutation,
  observe,
  owns,
  persistAgreement,
  restrictAgreement,
  validateOwnership,
} from "./agreement.ts";
import type { Binding, Observation } from "./agreement.ts";
import { retrieveSubscription } from "./discovery.ts";
import { dispatchMutation } from "./requests.ts";
import {
  inspectSchedule,
  matchesFuture,
  scheduleUpdate,
  singleItem,
  supportsAttachment,
} from "./schedule.ts";

const unknown = (cause: unknown) => new SubscriptionUnknown({ cause: Redacted.make(cause) });

// @lat: [[subscription#Subscription command decisions]]
export function changeProvider(ctx: StripeContext): ChangeProvider<StripeFailure> {
  return Effect.fnUntraced(function* (tx, request) {
    const binding = yield* bindingFor(tx, ctx, { currentAssignmentId: request.source.selectionId });
    if (
      !binding ||
      binding.source.endedAt ||
      binding.source.customerId !== request.source.customerId ||
      binding.row.replacementSubscriptionId ||
      binding.row.replacementInvoiceId
    )
      return yield* new SubscriptionUnknown();
    const { pendingMutation, stripeSubscriptionScheduleId } = binding.row;
    if (request.cutoff && !stripeSubscriptionScheduleId)
      return yield* new SubscriptionConflict({ selectionId: binding.source.id });
    const pending = mutation(pendingMutation);
    if (pending && (pending.action !== "schedule" || pending.selectionId !== request.selectionId))
      return yield* new SubscriptionUnknown();
    if (
      !pendingMutation &&
      request.selectionId &&
      request.selectionId === request.previousId &&
      stripeSubscriptionScheduleId &&
      request.boundary &&
      request.boundary > (yield* DateTime.nowAsDate)
    )
      return { execute: () => Effect.succeed({ outcome: "scheduled" } as const) };
    return {
      execute: (notify: (id: string) => Effect.Effect<void>) =>
        execute(ctx, binding, request, notify),
    };
  });
}

const execute = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Binding,
  request: ChangeRequest,
  notify: (id: string) => Effect.Effect<void>,
) {
  const { source, selectionId, previous } = request;
  const sub = yield* retrieveSubscription(ctx.stripe, binding.subscriptionId, "terms").pipe(
    Effect.mapError((error) => (selectionId ? unknown(error) : error)),
  );
  const observation = yield* observe(ctx, binding, sub);
  if (selectionId) {
    if (!request.boundary) return yield* new SubscriptionUnknown();
    const target = {
      ...request.target,
      selectionId,
      customerId: source.customerId,
      sourceAssignmentId: source.selectionId,
    };
    return yield* confirmChange(
      ctx,
      observation,
      sub,
      { source, target, boundary: request.boundary },
      notify,
    );
  }
  const conflict = new SubscriptionConflict({ selectionId: source.selectionId });
  const { status, period, cutoff } = observation;
  if (
    !period ||
    cutoff === undefined ||
    cutoff?.getTime() !== request.cutoff?.getTime() ||
    (status !== "active" && status !== "past_due" && status !== "trialing") ||
    (status === "trialing" && sub.trial_end !== period.currentPeriodEndAt.getTime() / 1000) ||
    !supportsAttachment(sub) ||
    sub.schedule === undefined ||
    sub.pending_update !== null ||
    singleItem(sub, source)?.id !== binding.row.stripeSubscriptionItemId ||
    (id(sub.schedule) !== binding.row.stripeSubscriptionScheduleId &&
      !(detachedSchedule(binding, sub) && !previous && !cutoff))
  ) {
    yield* restrictAgreement(ctx, observation, notify);
    return yield* conflict;
  }
  const boundary = period.currentPeriodEndAt;
  const seconds = boundary.getTime() / 1000;
  const owned = sub.schedule ? yield* ownedSchedule(ctx, binding, sub) : undefined;
  if (owned) {
    const { schedule, current } = owned;
    if (
      current.end_date !== seconds ||
      (previous
        ? !matchesFuture(schedule, previous, seconds)
        : schedule.phases.at(-1) !== current) ||
      (cutoff
        ? schedule.end_behavior !== "cancel" || cutoff.getTime() !== boundary.getTime()
        : schedule.end_behavior !== "release")
    )
      return yield* conflict;
  } else if (previous || cutoff) return yield* conflict;

  const reserved = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      yield* checkBinding(tx, ctx, binding);
      const target = yield* reserveChange(tx, ctx.tables, request, boundary);
      const key = `${owned ? "schedule" : "attach"}:${target.selectionId}`;
      const row = yield* reserveMutation(tx, ctx, binding, key, owned?.schedule.id ?? null);
      return { target, binding: row };
    }),
  );
  const { target } = reserved;
  const change = { source, target, boundary };
  const edit = owned
    ? { ...owned, binding: reserved.binding }
    : yield* attach(ctx, reserved.binding, sub, change);
  if (!edit) return yield* conflict;
  const update = scheduleUpdate(edit.current, target);
  const result = yield* updateSchedule(
    ctx,
    edit.schedule.id,
    update,
    `schedule:${target.selectionId}`,
  );
  if (!result) {
    return yield* billingTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        yield* checkBinding(tx, ctx, edit.binding);
        return yield* rejectChange(tx, ctx, change, edit.binding.row.id, edit.schedule.id);
      }),
    );
  }
  const latest = yield* updatedSubscription(ctx, edit.binding, result);
  const verified = yield* observe(ctx, edit.binding, latest);
  return yield* confirmChange(ctx, verified, latest, change, notify, result);
});

const rejectChange = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  change: Change,
  bindingId: string,
  stripeSubscriptionScheduleId: string,
) {
  const refused = yield* acceptChange(tx, ctx.tables, ctx.catalog, {
    ...change,
    state: "rejected",
    eligibility: undefined,
    cutoff: undefined,
  });
  yield* tx.update(ctx.tables.synza_stripe_subscription, bindingId, {
    stripeSubscriptionScheduleId,
    pendingMutation: null,
  });
  return refused;
});

function confirmChange(
  ctx: StripeContext,
  observation: Observation,
  sub: Stripe.Subscription,
  change: Change,
  notify: (id: string) => Effect.Effect<void>,
  response?: Stripe.SubscriptionSchedule,
) {
  return verifyChange(ctx, observation, sub, change, response).pipe(
    Effect.flatMap((evidence) =>
      billingTransaction(ctx.db, (tx) => recordChange(tx, ctx, evidence)),
    ),
    Effect.tapError(() => restrictAgreement(ctx, observation, notify)),
  );
}

const reserveMutation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  binding: Binding,
  pendingMutation: string,
  stripeSubscriptionScheduleId: string | null,
) {
  const changes = {
    pendingMutation,
    stripeSubscriptionScheduleId,
    observationRevision: binding.row.observationRevision + 1,
  };
  yield* tx.update(ctx.tables.synza_stripe_subscription, binding.row.id, changes);
  return { ...binding, row: { ...binding.row, ...changes } };
});

// @lat: [[stripe#Remote execution and local acceptance]]
const attach = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Binding,
  sub: Stripe.Subscription,
  change: Change,
) {
  const { target, boundary } = change;
  const schedule = yield* Effect.tryPromise({
    try: () =>
      ctx.stripe.subscriptionSchedules.create(
        { from_subscription: sub.id },
        { ...options, idempotencyKey: `attach:${target.selectionId}`, maxNetworkRetries: 0 },
      ),
    catch: (cause) => unknown(stripeError(cause)),
  });
  // Only this authenticated creation response can establish ownership of a new attachment.
  const current = inspectSchedule(schedule, { ...sub, schedule: schedule.id });
  if (
    schedule.object !== "subscription_schedule" ||
    !current ||
    schedule.end_behavior !== "release" ||
    current.end_date * 1000 !== boundary.getTime() ||
    schedule.phases.at(-1) !== current
  )
    return yield* new SubscriptionUnknown();
  const next = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const latest = yield* bindingFor(tx, ctx, { stripeSubscriptionId: binding.subscriptionId });
      const owner = yield* validateOwnership(binding, latest);
      const table = ctx.tables.synza_stripe_subscription;
      if (Option.isSome(yield* tx.one(table.where({ stripeSubscriptionScheduleId: schedule.id }))))
        return yield* new SubscriptionUnknown();
      // @lat: [[stripe#Subscription operations]]
      // Creation proves ownership, not permission to edit after a competing observation.
      if (owner.row.observationRevision !== binding.row.observationRevision) {
        yield* rejectChange(tx, ctx, change, owner.row.id, schedule.id);
        return;
      }
      return yield* reserveMutation(tx, ctx, owner, `schedule:${target.selectionId}`, schedule.id);
    }),
  );
  if (next) return { current, schedule, binding: next };
});

// @lat: [[stripe#Subscription operations]]
export const ownedSchedule = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Binding,
  sub: Stripe.Subscription,
  response?: Stripe.SubscriptionSchedule,
) {
  const key = binding.row.stripeSubscriptionScheduleId;
  const conflict = new SubscriptionConflict({ selectionId: binding.source.id });
  if (!validId(key) || id(sub.schedule) !== key) return yield* conflict;
  const schedule =
    response ??
    (yield* read(key, "subscriptionSchedules.retrieve", () =>
      ctx.stripe.subscriptionSchedules.retrieve(key, {}, options),
    ));
  if (schedule?.object !== "subscription_schedule" || schedule.id !== key)
    return yield* new SubscriptionUnknown();
  const current = inspectSchedule(schedule, sub);
  if (!current) return yield* conflict;
  return { schedule, current };
});

export function updateSchedule(
  ctx: StripeContext,
  scheduleId: string,
  params: Stripe.SubscriptionScheduleUpdateParams,
  key: string,
) {
  return dispatchMutation(
    ctx.stripe,
    key,
    (request) =>
      ctx.stripe.subscriptionSchedules.update(
        scheduleId,
        { ...params, expand: ["subscription"] },
        { ...request, maxNetworkRetries: 0 },
      ),
    ["phases[1][items][0][price]"],
  ).pipe(Effect.mapError(unknown));
}

export const updatedSubscription = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Binding,
  schedule: Stripe.SubscriptionSchedule,
) {
  if (
    schedule?.object !== "subscription_schedule" ||
    schedule.id !== binding.row.stripeSubscriptionScheduleId ||
    id(schedule.subscription) !== binding.subscriptionId ||
    id(schedule.customer) !== binding.customerRef
  )
    return yield* new SubscriptionUnknown();
  if (schedule.subscription && typeof schedule.subscription === "object")
    return schedule.subscription;
  return yield* retrieveSubscription(ctx.stripe, binding.subscriptionId, "terms").pipe(
    Effect.mapError(unknown),
  );
});

export type Change = { source: StartTerms; target: StartTerms; boundary: Date };

export const scheduledTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  binding: Binding,
) {
  const rows = yield* tx.all(
    ctx.tables.synza_subscription.where({
      sourceAssignmentId: binding.source.id,
      timing: "periodEnd",
      phase: { in: ["pending", "scheduled"] },
    }),
  );
  const paid = rows.filter((row) => row.billingInterval);
  const selection = paid.find((row) => row.phase === "pending") ?? paid[0];
  if (!selection) return;
  const pending = mutation(binding.row.pendingMutation);
  if (
    !selection.boundaryAt ||
    selection.customerId !== binding.source.customerId ||
    (selection.phase === "pending" &&
      (pending?.action !== "schedule" || pending.selectionId !== selection.id))
  )
    return yield* new SubscriptionUnknown();
  return {
    ...(yield* changeTerms(tx, ctx, binding, selection.id)),
    boundary: selection.boundaryAt,
  };
});

// @lat: [[stripe#Verification by operation]]
export const verifyChange = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  sub: Stripe.Subscription,
  change: Change,
  response?: Stripe.SubscriptionSchedule,
) {
  const { binding, status } = observation;
  const { source, target, boundary } = change;
  const seconds = boundary.getTime() / 1000;
  if (
    !owns(binding, sub) ||
    !binding.row.stripeSubscriptionScheduleId ||
    sub.schedule === undefined ||
    sub.pending_update !== null ||
    status === "canceled"
  )
    return yield* new SubscriptionUnknown();
  const owned = sub.schedule
    ? yield* ownedSchedule(ctx, binding, sub, response).pipe(Effect.mapError(unknown))
    : undefined;
  const now = yield* DateTime.nowAsDate;
  const application = appliedTerms(observation, sub, change, owned, now);
  const current = application?.observation ?? observation;
  if (current.cutoff === undefined) return yield* new SubscriptionUnknown();
  if (application && owned && !matchesFinalPhase(owned, current.cutoff))
    return yield* new SubscriptionUnknown();
  if (
    !application &&
    (now >= boundary ||
      !owned ||
      !matchesFuture(owned.schedule, target, seconds) ||
      current.cutoff !== null ||
      singleItem(sub, source)?.id !== binding.row.stripeSubscriptionItemId ||
      observation.period?.currentPeriodEndAt.getTime() !== boundary.getTime())
  )
    return yield* new SubscriptionUnknown();
  return {
    observation: current,
    change,
    applied: !!application,
    item: application?.item,
    detached: !owned,
  };
});

// @lat: [[stripe#Subscription operations]]
export function matchesFinalPhase(
  { schedule, current }: Effect.Success<ReturnType<typeof ownedSchedule>>,
  cutoff: Date | null,
) {
  return (
    schedule.phases.at(-1) === current &&
    (cutoff
      ? schedule.end_behavior === "cancel" && cutoff.getTime() === current.end_date * 1000
      : schedule.end_behavior === "release")
  );
}

// @lat: [[subscription#Scheduled activation]]
export function appliedTerms(
  observation: Observation,
  sub: Stripe.Subscription,
  { target, boundary }: Change,
  owned: Effect.Success<ReturnType<typeof ownedSchedule>> | undefined,
  now: Date,
) {
  const item = singleItem(sub, target);
  const period = itemPeriod(item);
  const seconds = boundary.getTime() / 1000;
  if (
    observation.status !== "canceled" &&
    validId(item?.id) &&
    period &&
    period.currentPeriodStartAt >= boundary &&
    period.currentPeriodStartAt <= now &&
    sub.metadata?.synza_subscription_id === target.selectionId &&
    sub.billing_cycle_anchor === seconds &&
    (!owned ||
      (owned.current.start_date === seconds &&
        owned.current.metadata?.synza_subscription_id === target.selectionId))
  ) {
    // Period-end cancellation follows the resulting item, not the superseded source.
    const cutoff =
      sub.cancel_at === null && sub.cancel_at_period_end === true
        ? period.currentPeriodEndAt
        : observation.cutoff;
    return {
      item,
      period,
      observation: { ...observation, period: undefined, restore: undefined, cutoff },
    };
  }
}

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const recordChange = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  evidence: Effect.Success<ReturnType<typeof verifyChange>>,
  invoiceId?: string,
) {
  const { observation, change, applied, item, detached } = evidence;
  const { binding, status, cutoff } = observation;
  const row = yield* checkBinding(tx, ctx, binding);
  if (invoiceId) yield* checkStartInvoice(tx, ctx, row, invoiceId);
  const result = yield* acceptChange(tx, ctx.tables, ctx.catalog, {
    ...change,
    state: applied ? "applied" : "scheduled",
    cutoff,
    eligibility:
      status === "active" || (!applied && status === "trialing")
        ? "eligible"
        : observation.eligibility,
  });
  const accepted = result.outcome === "accepted";
  const pending = mutation(binding.row.pendingMutation);
  const current = accepted && item ? itemPeriod(item) : applied ? undefined : observation.period;
  yield* persistAgreement(
    tx,
    ctx,
    { ...observation, period: current },
    {
      clear:
        pending?.action === "schedule" ||
        (applied && pending?.appliedId === change.target.selectionId),
      itemId: accepted ? item?.id : undefined,
      detached: detached && accepted,
      invoiceId,
    },
  );
  if (
    accepted &&
    binding.source.id !== change.target.selectionId &&
    change.target.planVersionId !== change.source.planVersionId
  )
    yield* tx.update(ctx.tables.synza_stripe_subscription, binding.row.id, {
      currentAssignmentId: change.target.selectionId,
    });
  return result;
});
