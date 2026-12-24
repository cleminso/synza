/* Edit an owned Schedule and verify its commercial phase against the bound Subscription. */
import { DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptChange,
  resolveScheduledChange,
  reserveChange,
  billingTransaction,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "synza/provider";
import type {
  VersionedSubscription,
  ChangeProvider,
  RecurringPrice,
  ScheduledChange as Change,
} from "synza/provider";

import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";
import { id, validId } from "#setup/read.ts";

import {
  readAgreement,
  checkAgreement,
  checkInvoiceClaim,
  detachedSchedule,
  itemPeriod,
  observe,
  ownedSchedule,
  updateAgreement,
  persistAgreement,
  restrictAgreement,
  updatedSubscription,
  validateAgreement,
} from "./agreement.ts";
import type { Agreement, Observation } from "./agreement.ts";
import { retrieveSubscription } from "./discovery.ts";
import { createSchedule, unknownOutcome, updateSchedule } from "./requests.ts";
import {
  inspectSchedule,
  matchesFinalPhase,
  matchesFuture,
  matchesTerms,
  scheduleUpdate,
  singleItem,
  supportsAttachment,
} from "./schedule.ts";

// @lat: [[subscription#Subscription command decisions]]
export function changeProvider(ctx: StripeContext): ChangeProvider<StripeFailure> {
  return Effect.fnUntraced(function* (source, sourcePrice, target, previousId, prior, existing) {
    const binding = yield* billingTransaction(ctx.db, (tx) =>
      readSchedule(ctx, tx, source, existing),
    );
    const existingBoundary = existing?.boundaryAt;
    if (
      existing &&
      !binding.mutation &&
      existing.id === previousId &&
      binding.stripeSubscriptionScheduleId &&
      existingBoundary &&
      existingBoundary > (yield* DateTime.nowAsDate)
    )
      return { outcome: "scheduled" } as const;
    const sub = yield* retrieveSubscription(ctx.stripe, binding.stripeSubscriptionId, "terms").pipe(
      Effect.mapError((error) => (existing ? unknownOutcome(error) : error)),
    );
    const observation = yield* observe(ctx, binding, sub);
    const original = { row: source, price: sourcePrice };
    if (existing) {
      if (!existingBoundary) return yield* new SubscriptionUnknown();
      return yield* confirmChange(ctx, observation, sub, {
        source: original,
        target: { row: existing, price: target },
        boundary: existingBoundary,
      });
    }
    const conflict = new SubscriptionConflict({ selectionId: source.id });
    const { status, period, cutoff } = observation;
    if (
      !period ||
      cutoff === undefined ||
      cutoff?.getTime() !== source.accessEndsAt?.getTime() ||
      (status !== "active" && status !== "past_due" && status !== "trialing") ||
      (status === "trialing" && sub.trial_end !== period.currentPeriodEndAt.getTime() / 1000) ||
      !supportsAttachment(sub, sourcePrice) ||
      sub.schedule === undefined ||
      sub.pending_update !== null ||
      sub.items.data[0].id !== binding.stripeSubscriptionItemId ||
      (id(sub.schedule) !== binding.stripeSubscriptionScheduleId &&
        !(detachedSchedule(binding, sub) && !prior && !cutoff))
    ) {
      return {
        outcome: "unknown",
        changed: yield* restrictAgreement(ctx, observation),
        failure: conflict,
      } as const;
    }
    const boundary = period.currentPeriodEndAt;
    const seconds = boundary.getTime() / 1000;
    const owned = sub.schedule ? yield* ownedSchedule(ctx, binding, sub) : undefined;
    if (owned) {
      if (owned.current.end_date !== seconds) return yield* conflict;
      const matches = prior
        ? !cutoff && matchesFuture(owned, prior, seconds)
        : matchesFinalPhase(owned, cutoff);
      if (!matches) return yield* conflict;
    } else if (prior || cutoff) return yield* conflict;

    const reserved = yield* billingTransaction(ctx.db, (tx) =>
      reserveSchedule(
        ctx,
        tx,
        observation,
        source,
        sourcePrice,
        target,
        previousId,
        boundary,
        owned?.id,
      ),
    );
    const replacement = { row: reserved.row, price: target };
    const change = { source: original, target: replacement, boundary };
    if (reserved.kind === "continue") {
      const latest = yield* retrieveSubscription(
        ctx.stripe,
        binding.stripeSubscriptionId,
        "terms",
      ).pipe(Effect.mapError(unknownOutcome));
      return yield* confirmChange(
        ctx,
        yield* observe(ctx, reserved.binding, latest),
        latest,
        change,
      );
    }
    const edit = owned
      ? { ...owned, binding: reserved.binding }
      : yield* attach(ctx, reserved.binding, sub, change);
    if (!edit) return yield* conflict;
    const update = scheduleUpdate(edit.current, replacement);
    const result = yield* updateSchedule(
      ctx.stripe,
      edit.id,
      update,
      `schedule:${reserved.row.id}`,
    );
    if (!result) {
      return yield* billingTransaction(ctx.db, (tx) =>
        checkAgreement(ctx, tx, edit.binding).pipe(
          Effect.flatMap((current) => rejectChange(ctx, tx, change, current, edit.id)),
        ),
      );
    }
    const latest = yield* updatedSubscription(ctx, edit.binding, result);
    const verified = yield* observe(ctx, edit.binding, latest);
    return yield* confirmChange(ctx, verified, latest, change, result);
  });
}

const readSchedule = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  source: VersionedSubscription,
  existing: VersionedSubscription | undefined,
) {
  const binding = yield* readAgreement(ctx, tx, source);
  if (
    !binding ||
    source.endedAt ||
    binding.replacementSubscriptionId ||
    binding.replacementInvoiceId
  )
    return yield* new SubscriptionUnknown();
  if (source.accessEndsAt && !binding.stripeSubscriptionScheduleId)
    return yield* new SubscriptionConflict({ selectionId: source.id });
  const mutation = binding.mutation;
  if (mutation && (mutation.action !== "schedule" || mutation.selectionId !== existing?.id))
    return yield* new SubscriptionUnknown();
  return binding;
});

const reserveSchedule = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  observation: Observation,
  source: VersionedSubscription,
  sourcePrice: RecurringPrice,
  target: RecurringPrice,
  previousId: string | undefined,
  boundary: Date,
  scheduleId: string | undefined,
) {
  const current = yield* checkAgreement(ctx, tx, observation.binding);
  const reservation = yield* reserveChange(
    ctx,
    tx,
    source,
    sourcePrice,
    target,
    observation.condition,
    { boundary, previousId },
  );
  if (reservation.kind === "continue") {
    if (
      current.mutation?.action !== "schedule" ||
      current.mutation.selectionId !== reservation.row.id ||
      reservation.row.boundaryAt?.getTime() !== boundary.getTime()
    )
      return yield* new SubscriptionUnknown();
    return { ...reservation, binding: current };
  }
  const row = yield* updateAgreement(ctx, tx, current, {
    pendingMutation: `${scheduleId ? "schedule" : "attach"}:${reservation.row.id}`,
    stripeSubscriptionScheduleId: scheduleId ?? null,
  });
  return { ...reservation, binding: row };
});

const rejectChange = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  change: Change,
  binding: Agreement,
  stripeSubscriptionScheduleId: string,
) {
  const refused = yield* acceptChange(ctx, tx, change, "rejected");
  yield* updateAgreement(ctx, tx, binding, {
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
  response?: Stripe.SubscriptionSchedule,
) {
  return verifyChange(ctx, observation, sub, change, response).pipe(
    Effect.flatMap((evidence) =>
      billingTransaction(ctx.db, (tx) => recordChange(ctx, tx, evidence)),
    ),
    Effect.catch((failure) =>
      restrictAgreement(ctx, observation).pipe(
        Effect.map((changed) => ({ outcome: "unknown", changed, failure }) as const),
      ),
    ),
  );
}

// @lat: [[stripe#Remote execution and local acceptance]]
const attach = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Agreement,
  sub: Stripe.Subscription,
  change: Change,
) {
  const { target, boundary } = change;
  const schedule = yield* createSchedule(ctx.stripe, sub.id, target.row.id);
  // Only this authenticated creation response can establish ownership of a new attachment.
  const owned = inspectSchedule(schedule, { ...sub, schedule: schedule.id });
  if (
    schedule.object !== "subscription_schedule" ||
    !owned ||
    owned.current.end_date * 1000 !== boundary.getTime() ||
    !matchesFinalPhase(owned, null)
  )
    return yield* new SubscriptionUnknown();
  const next = yield* billingTransaction(ctx.db, (tx) =>
    recordAttachment(ctx, tx, binding, change, schedule.id),
  );
  if (next) return { ...owned, binding: next };
});

// @lat: [[stripe#Subscription operations]]
const recordAttachment = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  binding: Agreement,
  change: Change,
  stripeSubscriptionScheduleId: string,
) {
  const latest = yield* readAgreement(ctx, tx, binding.stripeSubscriptionId);
  const owner = yield* validateAgreement(binding, latest, "attachment");
  const table = ctx.tables.synza_stripe_subscription;
  if (Option.isSome(yield* tx.one(table.where({ stripeSubscriptionScheduleId }))))
    return yield* new SubscriptionUnknown();
  // A competing observation prevents editing the newly owned Schedule.
  if (owner.observationRevision !== binding.observationRevision) {
    yield* rejectChange(ctx, tx, change, owner, stripeSubscriptionScheduleId);
    return;
  }
  return yield* updateAgreement(ctx, tx, owner, {
    pendingMutation: `schedule:${change.target.row.id}`,
    stripeSubscriptionScheduleId,
  });
});

export const scheduledTerms = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  binding: Agreement,
) {
  const change = yield* resolveScheduledChange(ctx, tx, binding.currentAssignment);
  if (!change) return;
  const selection = change.target.row;
  const pending = binding.mutation;
  if (
    selection.phase === "pending" &&
    (pending?.action !== "schedule" || pending.selectionId !== selection.id)
  )
    return yield* new SubscriptionUnknown();
  return change;
});

// @lat: [[stripe#Verification by operation]]
export const verifyChange = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  sub: Stripe.Subscription,
  change: Change,
  response?: Stripe.SubscriptionSchedule,
) {
  const { binding } = observation;
  if (
    !binding.stripeSubscriptionScheduleId ||
    sub.pending_update !== null ||
    sub.schedule === undefined ||
    observation.status === "canceled"
  )
    return yield* new SubscriptionUnknown();
  const owned = sub.schedule
    ? yield* ownedSchedule(ctx, binding, sub, response).pipe(Effect.mapError(unknownOutcome))
    : undefined;
  const evidence = yield* inspectChange(observation, sub, change, owned);
  if (
    !evidence.application &&
    (observation.cutoff !== null ||
      !owned ||
      !matchesFuture(owned, change.target, change.boundary.getTime() / 1000))
  )
    return yield* new SubscriptionUnknown();
  return evidence;
});

// @lat: [[subscription#Scheduled activation]]
export const inspectChange = Effect.fnUntraced(function* (
  observation: Exclude<Observation, { status: "canceled" }>,
  sub: Stripe.Subscription,
  change: Change,
  owned: Effect.Success<ReturnType<typeof ownedSchedule>> | undefined,
) {
  const now = yield* DateTime.nowAsDate;
  const { target, boundary, source } = change;
  const item = singleItem(sub);
  if (!item) return yield* new SubscriptionUnknown();
  const period = itemPeriod(item);
  const seconds = boundary.getTime() / 1000;
  if (
    matchesTerms(sub, item, target.price) &&
    validId(item.id) &&
    period &&
    period.currentPeriodStartAt >= boundary &&
    period.currentPeriodStartAt <= now &&
    sub.metadata?.synza_subscription_id === target.row.id &&
    sub.billing_cycle_anchor === seconds &&
    (!owned ||
      (owned.current.start_date === seconds &&
        owned.current.metadata?.synza_subscription_id === target.row.id))
  ) {
    // Period-end cancellation follows the resulting item, not the superseded source.
    const cutoff =
      sub.cancel_at === null && sub.cancel_at_period_end === true
        ? period.currentPeriodEndAt
        : observation.cutoff;
    if (cutoff === undefined || (owned && !matchesFinalPhase(owned, cutoff)))
      return yield* new SubscriptionUnknown();
    return {
      change,
      application: { item, period },
      detached: !owned,
      observation: { ...observation, period: undefined, restore: undefined, cutoff },
    };
  }
  if (
    !owned ||
    now >= boundary ||
    observation.cutoff === undefined ||
    !matchesTerms(sub, item, source.price) ||
    item.id !== observation.binding.stripeSubscriptionItemId ||
    observation.period?.currentPeriodEndAt.getTime() !== boundary.getTime() ||
    owned.current.end_date !== seconds
  )
    return yield* new SubscriptionUnknown();
  return {
    change,
    application: undefined,
    detached: false,
    observation,
  };
});

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const recordChange = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  evidence: Effect.Success<ReturnType<typeof verifyChange>>,
  invoiceId?: string,
) {
  const { observation, change, application, detached } = evidence;
  const applied = !!application;
  const { binding } = observation;
  const row = yield* checkAgreement(ctx, tx, binding);
  if (invoiceId) yield* checkInvoiceClaim(ctx, tx, row.stripeInvoiceId, invoiceId);
  const result = yield* acceptChange(
    ctx,
    tx,
    change,
    applied ? "applied" : "scheduled",
    observation,
  );
  const accepted = result.outcome === "accepted";
  const pending = binding.mutation;
  const current = accepted && application ? application.period : observation.period;
  const next = yield* persistAgreement(
    ctx,
    tx,
    { ...observation, period: current },
    {
      clear:
        pending?.action === "schedule" || (applied && pending?.appliedId === change.target.row.id),
      itemId: accepted ? application?.item.id : undefined,
      currentAssignmentId: accepted ? result.assignmentId : undefined,
      detached: detached && accepted,
      invoiceId,
    },
  );
  return { ...result, next };
});
