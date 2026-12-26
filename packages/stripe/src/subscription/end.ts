/* Confirm End or clearance without repeating an uncertain Stripe update. */
import { Cause, Effect, Random } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptAgreement,
  reconcileEnd,
  checkpointEnd,
  endAfterUpgrade,
  acceptEnd,
  admitEnd,
  billingTransaction,
  reserveEnd,
  resolveChange,
  resolveTerms,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "synza/provider";
import type {
  AgreementFacts,
  EndProvider,
  EndRequest,
  RenewalResult,
  SubscriptionOccurrence,
  PricedSubscription,
} from "synza/provider";

import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";

import {
  readAgreement,
  updateAgreement,
  checkAgreement,
  confirmedIntent,
  detachedSchedule,
  failedRenewal,
  observe,
  ownedSchedule,
  persistAgreement,
  restrictAgreement,
  updatedSubscription,
} from "./agreement.ts";
import type { Agreement, Observation, ObservedSubscription } from "./agreement.ts";
import { inspectChange, scheduledTerms } from "./change.ts";
import { retrieveSubscription } from "./discovery.ts";
import { dispatchMutation, unknownOutcome, updateSchedule } from "./requests.ts";
import { matchesFinalPhase, matchesFuture, scheduleUpdate, singleItem } from "./schedule.ts";
import { pendingUpgrade, verifyUpgrade, recordUpgrade } from "./upgrade.ts";

// @lat: [[subscription#Subscription command decisions]]
export function endProvider(ctx: StripeContext): EndProvider<StripeFailure> {
  return (request) => end(ctx, request);
}

const end = Effect.fnUntraced(function* (
  ctx: StripeContext,
  request: EndRequest,
): Effect.fn.Return<EndResult, StripeFailure> {
  const work = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const binding = yield* readAgreement(ctx, tx, request.source);
      if (!binding) return yield* new SubscriptionConflict({ assignmentId: request.source.id });
      const pending = binding.mutation;
      const unresolved = pending?.action === "attach" ? "unknown" : pending?.action;
      const admission = yield* admitEnd(request, binding.currentAssignment, unresolved);
      if (admission === "noop") return;
      const replacement = binding.replacementSubscriptionId
        ? yield* resolveChange(
            ctx,
            tx,
            binding.currentAssignment,
            binding.replacementSubscriptionId,
          )
        : undefined;
      const selectionId =
        pending?.action === "schedule" ? pending.selectionId : request.scheduledChangeId;
      const terms = yield* Effect.result(
        renewalTerms(ctx, tx, binding, request.action, selectionId, replacement?.source),
      );
      return { binding, replacement, terms };
    }),
  );
  if (!work) return { outcome: "accepted" };
  const { binding, replacement, terms } = work;
  const { mutation, currentAssignment: source } = binding;
  // The stored cutoff cannot distinguish explicit cancellation from period end or Schedule control.
  const sub = yield* retrieveSubscription(ctx.stripe, binding.stripeSubscriptionId, "terms").pipe(
    // @lat: [[boundaries#Failures and diagnostics]]
    Effect.mapError((cause) => (mutation ? unknownOutcome(cause) : cause)),
  );
  const observed = yield* observe(ctx, binding, sub);
  if (observed.status === "canceled") return yield* recordEnd(ctx, request, observed);
  // @lat: [[stripe#Subscription operations]]
  const pendingPayment = replacement && pendingUpgrade(binding, sub, replacement);
  const anchor = pendingPayment?.anchor;
  if (terms._tag === "Failure" || (pendingPayment && sub.schedule)) {
    const failure =
      terms._tag === "Failure"
        ? terms.failure
        : new SubscriptionConflict({ assignmentId: source.id });
    return yield* failedRenewal(ctx, observed, Cause.fail(failure), anchor);
  }
  const schedule = terms.success;
  const verified = yield* Effect.result(
    verifyRenewal(ctx, observed, schedule).pipe(
      Effect.mapError((cause) => (mutation ? unknownOutcome(cause) : cause)),
    ),
  );
  if (verified._tag === "Failure")
    return yield* failedRenewal(ctx, observed, Cause.fail(verified.failure), anchor);
  const evidence = verified.success;
  const { current, owned, applied, confirmed, detached } = evidence;
  const adjustment =
    !confirmed && replacement && !pendingPayment
      ? yield* verifyUpgrade(ctx, current, replacement, { kind: "end", owned })
      : undefined;
  if (!adjustment) {
    const outcome = reconcileEnd(
      request,
      source,
      current,
      !!applied,
      confirmed || (!binding.stripeSubscriptionScheduleId && !sub.schedule),
      confirmedIntent(current),
    );
    if (outcome === "refused")
      return { outcome: "refused", occurrences: yield* restrictAgreement(ctx, current) };
    if (outcome === "unknown") return yield* new SubscriptionUnknown();
    if (outcome === "confirmed")
      return yield* recordEnd(
        ctx,
        request,
        current,
        detached,
        applied?.change.target.row.id,
        anchor,
      );
  }
  const form = request.action === "cancel" ? "end" : sub.cancel_at_period_end ? "resume" : "clear";
  const nonce = `${form}:${request.source.id}.${yield* Random.nextInt}`;
  const prior = yield* billingTransaction(ctx.db, prepare).pipe(
    Effect.catchTag("SubscriptionUnknown", (failure) =>
      adjustment ? failedRenewal(ctx, current, Cause.fail(failure), anchor) : Effect.fail(failure),
    ),
  );
  if ("outcome" in prior) return prior;
  const occurrences = "key" in prior ? [] : prior.occurrences;
  const dispatched = yield* Effect.exit(
    Effect.gen(function* () {
      // @lat: [[storage#Acceptance composition]]
      // A recovered edit or restriction must survive failure of the dependent reservation.
      const reserved =
        "key" in prior
          ? prior
          : yield* billingTransaction(ctx.db, (tx) =>
              checkAgreement(ctx, tx, prior.binding).pipe(
                Effect.flatMap((row) => reserve(tx, row)),
              ),
            );
      return yield* dispatchEnd(ctx, request, reserved, evidence, schedule, form);
    }),
  );
  if (dispatched._tag === "Failure") {
    if (!occurrences.length || Cause.hasInterrupts(dispatched.cause)) return yield* dispatched;
    return { outcome: "unknown", occurrences, failure: dispatched.cause };
  }
  if (!occurrences.length) return dispatched.value;
  return {
    ...dispatched.value,
    occurrences: [...occurrences, ...(dispatched.value.occurrences ?? [])],
  };

  function prepare(tx: JazzTransaction) {
    return Effect.gen(function* () {
      // @lat: [[subscription#Pending payments and unknown outcomes]]
      if (adjustment) {
        const result = yield* recordUpgrade(ctx, tx, adjustment);
        const outcome = endAfterUpgrade(
          request,
          result,
          current,
          !!mutation && !adjustment.cleared,
        );
        if (outcome !== "proceed") return { outcome, occurrences: result.occurrences } as const;
        return continuation("binding" in result ? result.binding : undefined, result.occurrences);
      }
      const row = yield* checkAgreement(ctx, tx, binding);
      const checkpoint = yield* checkpointEnd(
        ctx,
        tx,
        row.currentAssignment,
        current,
        mutation?.action === "schedule" ? applied?.change : undefined,
      );
      if (!checkpoint) return yield* reserve(tx, row);
      const next = yield* persistAgreement(ctx, tx, current, {
        clear: mutation?.action === "schedule",
        pendingAnchor: anchor,
      });
      return continuation(next, checkpoint.occurrences);
    });
  }

  function continuation(
    next: Agreement | undefined,
    occurrences: readonly SubscriptionOccurrence[],
  ): EndResult | { binding: Agreement; occurrences: readonly SubscriptionOccurrence[] } {
    return next ? { binding: next, occurrences } : { outcome: "refused" as const, occurrences };
  }

  function reserve(
    tx: JazzTransaction,
    row: Agreement,
  ): Effect.Effect<EndReservation, StripeFailure> {
    return Effect.gen(function* () {
      if ((sub.schedule && !owned) || current.cutoff === undefined)
        return yield* new SubscriptionConflict({ assignmentId: request.source.id });
      const successor = yield* reserveEnd(ctx, tx, request, row.currentAssignment);
      // A retry of End on an applied target must never become a source withdrawal.
      const appliedId = applied?.change.target.row.id;
      const key = `${nonce}:${successor?.selectionId ?? ""}${appliedId ? `:${appliedId}` : ""}`;
      const next = yield* updateAgreement(ctx, tx, row, {
        pendingMutation: key,
        ...(anchor && { replacementAnchorAt: anchor }),
        ...(detached && { stripeSubscriptionScheduleId: null }),
      });
      return { key, withdrawOnRefusal: successor?.withdrawOnRefusal, binding: next };
    });
  }
});

// A delivery discovers the pending operation. A command must match its authorized selection.
export const renewalTerms = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  binding: Agreement,
  action?: EndRequest["action"],
  selectionId?: string,
  source?: PricedSubscription,
) {
  if (!binding.stripeSubscriptionScheduleId) {
    if (selectionId) return yield* new SubscriptionUnknown();
    return;
  }
  const scheduled = !action || selectionId ? yield* scheduledTerms(ctx, tx, binding) : undefined;
  if (selectionId && scheduled?.target.row.id !== selectionId)
    return yield* new SubscriptionUnknown();
  const pending = binding.mutation;
  const renewal =
    action ??
    (pending?.action === "cancel" || pending?.action === "resume" ? pending.action : undefined);
  // A delivery can observe clearance of a confirmed End without an outstanding request.
  if (!renewal && (scheduled || pending || !binding.currentAssignment.accessEndsAt))
    return { scheduled };
  return {
    action: renewal,
    scheduled,
    source:
      scheduled?.source ?? source ?? (yield* resolveTerms(ctx, tx, binding.currentAssignment)),
  };
});
type Terms = Effect.Success<ReturnType<typeof renewalTerms>>;
type Renewal = Effect.Success<ReturnType<typeof verifyRenewal>>;
type EndResult = RenewalResult<StripeFailure>;
interface EndReservation {
  readonly key: string;
  readonly binding: Agreement;
  readonly withdrawOnRefusal: AgreementFacts | undefined;
}

// @lat: [[stripe#Remote execution and local acceptance]]
const dispatchEnd = Effect.fnUntraced(function* (
  ctx: StripeContext,
  request: EndRequest,
  reserved: EndReservation,
  { owned, detached }: Renewal,
  schedule: Terms,
  form: "clear" | "resume" | "end",
): Effect.fn.Return<EndResult, StripeFailure> {
  const cancel = request.action === "cancel";
  const conflict = new SubscriptionConflict({ assignmentId: request.source.id });
  if (owned) {
    const params = scheduleUpdate(owned.current, request.action);
    const result = yield* updateSchedule(ctx.stripe, owned.id, params, reserved.key);
    if (!result) return yield* new SubscriptionUnknown();
    const latest = yield* updatedSubscription(ctx, reserved.binding, result);
    return yield* confirmResponse(
      ctx,
      request,
      reserved.binding,
      latest,
      schedule,
      owned.current.end_date,
      result,
    );
  }
  const params = form === "clear" ? { cancel_at: "" as const } : { cancel_at_period_end: cancel };
  const result = yield* dispatchMutation(
    ctx.stripe,
    reserved.key,
    (options) =>
      ctx.stripe.subscriptions.update(reserved.binding.stripeSubscriptionId, params, options),
    "parameter_invalid_empty",
  ).pipe(Effect.mapError(unknownOutcome));
  if (result === null) {
    yield* billingTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        const row = yield* checkAgreement(ctx, tx, reserved.binding);
        if (reserved.withdrawOnRefusal) yield* acceptAgreement(ctx, tx, reserved.withdrawOnRefusal);
        yield* updateAgreement(ctx, tx, row, {
          pendingMutation: null,
        });
      }),
    );
    return yield* conflict;
  }
  return yield* confirmResponse(
    ctx,
    request,
    reserved.binding,
    result,
    detached ? undefined : schedule,
  );
});

// @lat: [[stripe#Subscription operations]]
const confirmResponse = Effect.fnUntraced(function* (
  ctx: StripeContext,
  request: EndRequest,
  binding: Agreement,
  latest: Stripe.Subscription,
  schedule: Terms,
  phaseEnd?: number,
  response?: Stripe.SubscriptionSchedule,
): Effect.fn.Return<EndResult, StripeFailure> {
  const observed = yield* observe(ctx, binding, latest);
  if (observed.status === "canceled" || !schedule) return yield* recordEnd(ctx, request, observed);
  return yield* verifyRenewal(ctx, observed, schedule, response).pipe(
    Effect.mapError(unknownOutcome),
    Effect.flatMap((after) =>
      after.owned?.current.end_date !== phaseEnd
        ? Effect.fail(new SubscriptionUnknown())
        : recordEnd(
            ctx,
            request,
            after.current,
            after.detached,
            after.applied?.change.target.row.id,
          ),
    ),
    Effect.catchCauseIf(
      (cause) => cause.reasons.every(Cause.isFailReason),
      (cause) => failedRenewal(ctx, observed, cause),
    ),
  );
});

// @lat: [[subscription#Cancel and move to Free]]
function recordEnd(
  ctx: StripeContext,
  request: EndRequest,
  observation: Observation,
  detached = false,
  appliedId?: string,
  pendingAnchor?: Date,
) {
  const intent = confirmedIntent(observation);
  return billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      yield* checkAgreement(ctx, tx, observation.binding);
      const result = yield* acceptEnd(
        ctx,
        tx,
        request,
        observation,
        appliedId,
        intent?.confirmFreeId,
      );
      yield* persistAgreement(ctx, tx, observation, { ...intent, detached, pendingAnchor });
      return result;
    }),
  );
}

// @lat: [[stripe#Subscription operations]]
export const verifyRenewal = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: ObservedSubscription,
  terms: Terms,
  sourceSchedule: Stripe.SubscriptionSchedule | "command" | "delivery" = "command",
) {
  const { binding, subscription: sub } = observation;
  const unknown = new SubscriptionUnknown();
  if (observation.status === "canceled") return yield* unknown;
  const pending = binding.mutation;
  const owned = sub.schedule ? yield* ownedSchedule(ctx, binding, sub, sourceSchedule) : undefined;
  if (!terms) {
    if (owned) return yield* unknown;
    return {
      current: observation,
      owned: undefined,
      // @lat: [[subscription#Resume]]
      // Confirm clearance independently of a concurrent replacement. Never repeat Resume.
      confirmed: pending?.action === "resume" && observation.cutoff === null,
      detached: false,
      applied: undefined,
    };
  }
  const { scheduled, source, action } = terms;
  const released = detachedSchedule(binding, sub);
  if (
    !source ||
    sub.schedule === undefined ||
    (sub.pending_update !== null && !(binding.replacementSubscriptionId && released))
  )
    return yield* unknown;
  const change = scheduled && (yield* inspectChange(observation, scheduled, owned));
  const applied = change?.application ? change : undefined;
  const appliedId = applied?.change.target.row.id;
  const current = change?.observation ?? observation;
  const { cutoff } = current;
  if (pending?.action === "schedule") {
    if (!appliedId || appliedId !== pending.selectionId || cutoff !== null) return yield* unknown;
  } else if (pending && (pending.action !== action || pending.appliedId !== appliedId))
    return yield* unknown;
  if (!scheduled && singleItem(sub, source.price)?.id !== binding.stripeSubscriptionItemId)
    return yield* unknown;
  const period = applied?.application?.period ?? observation.period;
  if (!period || cutoff === undefined) return yield* unknown;
  const detached = !applied && released;
  const cancel = action === "cancel";
  const final = !!applied || !owned || matchesFinalPhase(owned, cutoff);
  const confirmed = action !== undefined && cancel === !!cutoff && final;
  if (!owned) {
    if (!detached && !applied) return yield* unknown;
  } else if (!scheduled || applied) {
    if (!final || owned.current.end_date * 1000 !== period.currentPeriodEndAt.getTime())
      return yield* unknown;
  } else if (
    !pending &&
    !(cancel && confirmed) &&
    !matchesFuture(owned, scheduled.target, scheduled.boundary.getTime() / 1000)
  )
    return yield* unknown;
  if (pending && pending.action !== "schedule" && !confirmed) return yield* unknown;
  return { current, owned, confirmed, detached, applied };
});
