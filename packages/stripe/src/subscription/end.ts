/* Confirm End or clearance without repeating an uncertain Stripe update. */
import { Effect, Random } from "effect";
import type { Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptAgreement,
  acceptEnd,
  admitEnd,
  billingTransaction,
  reserveEnd,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "synza/provider";
import type { EndProvider, EndRequest, RenewalResult, SubscriptionTerms } from "synza/provider";

import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";

import {
  readAgreement,
  updateAgreement,
  changeTerms,
  selectionTerms,
  checkAgreement,
  confirmedIntent,
  detachedSchedule,
  observe,
  ownedSchedule,
  persistAgreement,
  recordAgreement,
  restrictAgreement,
  restriction,
  updatedSubscription,
} from "./agreement.ts";
import type { Agreement, Observation } from "./agreement.ts";
import { inspectChange, recordChange, scheduledTerms } from "./change.ts";
import { retrieveSubscription } from "./discovery.ts";
import { dispatchMutation, unknownOutcome, updateSchedule } from "./requests.ts";
import { matchesFinalPhase, matchesFuture, scheduleUpdate, singleItem } from "./schedule.ts";
import { pendingUpgrade, verifyUpgrade, recordUpgrade } from "./upgrade.ts";

// @lat: [[subscription#Subscription command decisions]]
export function endProvider(ctx: StripeContext): EndProvider<StripeFailure> {
  return Effect.fnUntraced(function* (tx, request, current) {
    const binding = yield* readAgreement(ctx, tx, current);
    if (!binding) return yield* new SubscriptionConflict({ selectionId: request.assignmentId });
    const pending = binding.mutation;
    const recovering =
      pending?.action === "schedule" && request.action === "cancel" && !request.freeVersionId;
    const unresolved =
      pending?.action === "cancel" || pending?.action === "resume" ? pending.action : undefined;
    if (pending && !unresolved && !recovering) return yield* new SubscriptionUnknown();
    const admission = yield* admitEnd(request, binding.currentAssignment, unresolved);
    if (admission === "noop") return Effect.succeed({ outcome: "accepted" } as const);
    const replacement = binding.replacementSubscriptionId
      ? yield* changeTerms(ctx, tx, binding, binding.replacementSubscriptionId)
      : undefined;
    const selectionId = recovering ? pending.selectionId : request.scheduledChangeId;
    const terms = yield* Effect.result(
      renewalTerms(ctx, tx, binding, request.action, selectionId, replacement?.source),
    );
    return executeEnd(ctx, binding, request, replacement, terms);
  });
}

// A delivery discovers the pending operation. A command must match its authorized selection.
export const renewalTerms = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  binding: Agreement,
  action?: EndRequest["action"],
  selectionId?: string,
  source?: SubscriptionTerms,
) {
  if (!binding.stripeSubscriptionScheduleId) {
    if (selectionId) return yield* new SubscriptionUnknown();
    return;
  }
  const scheduled = !action || selectionId ? yield* scheduledTerms(ctx, tx, binding) : undefined;
  if (selectionId && scheduled?.target.selectionId !== selectionId)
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
      scheduled?.source ?? source ?? (yield* selectionTerms(ctx, tx, binding.currentAssignment)),
  };
});
type Terms = Effect.Success<ReturnType<typeof renewalTerms>>;
type Replacement = Effect.Success<ReturnType<typeof changeTerms>>;
type Renewal = Effect.Success<ReturnType<typeof verifyRenewal>>;
type EndResult = RenewalResult<StripeFailure>;

// @lat: [[stripe#Subscription operations]]
const executeEnd = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Agreement,
  request: EndRequest,
  replacement: Replacement | undefined,
  terms: Result.Result<Terms, StripeFailure>,
): Effect.fn.Return<EndResult, StripeFailure> {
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
    const changed = yield* restrictAgreement(ctx, observed, anchor);
    const failure =
      terms._tag === "Failure"
        ? terms.failure
        : new SubscriptionConflict({ selectionId: source.id });
    return { outcome: "unknown", changed, failure };
  }
  const schedule = terms.success;
  const verified = yield* Effect.result(verifyRenewal(ctx, observed, sub, schedule));
  if (verified._tag === "Failure") {
    const changed = yield* restrictAgreement(ctx, observed, anchor);
    return { outcome: "unknown", changed, failure: verified.failure };
  }
  const evidence = verified.success;
  const { current, applied, confirmed, detached } = evidence;
  if (
    applied &&
    (request.freeVersionId || (request.action === "resume" && !source.accessEndsAt && !mutation))
  ) {
    const changed = yield* restrictAgreement(ctx, current);
    return {
      outcome: "refused",
      changed,
      failure: new SubscriptionConflict({ selectionId: source.id }),
    };
  }
  // An applied target remains pending commercial activation even if renewal stops.
  const end = applied ? { ...request, scheduledChangeId: undefined } : request;
  if (confirmed) return yield* recordEnd(ctx, end, current, detached, anchor);
  const prior = yield* reconcileEnd(
    ctx,
    end,
    sub,
    evidence,
    pendingPayment ? undefined : replacement,
    anchor,
  );
  if ("outcome" in prior) return prior;
  const dispatched = yield* Effect.result(
    dispatchEnd(ctx, end, prior.binding, sub, evidence, schedule, anchor),
  );
  if (dispatched._tag === "Failure")
    return { outcome: "unknown", changed: prior.changed, failure: dispatched.failure };
  return { ...dispatched.success, changed: dispatched.success.changed ?? prior.changed };
});

const reconcileEnd = Effect.fnUntraced(function* (
  ctx: StripeContext,
  request: EndRequest,
  sub: Stripe.Subscription,
  { current, applied, owned }: Renewal,
  replacement: Replacement | undefined,
  anchor?: Date,
): Effect.fn.Return<
  EndResult | { binding: Agreement; changed?: string | undefined },
  StripeFailure
> {
  const { binding } = current;
  const { mutation, currentAssignment: source } = binding;
  const cancel = request.action === "cancel";
  // @lat: [[subscription#Pending payments and unknown outcomes]]
  if (replacement) {
    const upgrade = yield* verifyUpgrade(ctx, current, sub, replacement, { kind: "end", owned });
    const result = yield* billingTransaction(ctx.db, (tx) => recordUpgrade(ctx, tx, upgrade));
    const { changed } = result;
    if (result.outcome !== "closed")
      return {
        changed,
        outcome:
          result.outcome === "activated" || result.outcome === "alreadyActive"
            ? "refused"
            : "unknown",
      };
    if (current.cutoff === undefined || (mutation && !upgrade.facts.cleared))
      return { outcome: "unknown", changed };
    if (cancel === (current.cutoff !== null))
      return { outcome: cancel ? "scheduled" : "accepted", changed };
    return result.binding ? { binding: result.binding, changed } : { outcome: "refused", changed };
  }
  // A repeat that cannot confirm the request must not invalidate the creator's response.
  if (
    mutation &&
    !applied &&
    !confirmedIntent(current).clear &&
    !current.eligibility &&
    current.cutoff?.getTime() === source.accessEndsAt?.getTime()
  )
    return yield* new SubscriptionUnknown();
  if (
    !binding.stripeSubscriptionScheduleId &&
    !sub.schedule &&
    current.cutoff !== undefined &&
    (mutation || cancel === (current.cutoff !== null))
  )
    return yield* recordEnd(ctx, request, current, false, anchor);
  const earlier = current.cutoff && source.accessEndsAt && current.cutoff < source.accessEndsAt;
  const recovered = mutation && applied;
  if (
    recovered ||
    earlier ||
    (current.eligibility === "ineligible" && source.eligibility !== "ineligible")
  ) {
    // Application proves the lost edit. Cancel does not grant or restore access.
    const { changed, next } = yield* billingTransaction(ctx.db, (tx) =>
      recovered
        ? recordChange(ctx, tx, { ...recovered, eligibility: current.eligibility })
        : recordAgreement(ctx, tx, restriction(current), { pendingAnchor: anchor }),
    );
    return next ? { binding: next, changed } : { outcome: "refused", changed };
  }
  return { binding };
});

// @lat: [[stripe#Remote execution and local acceptance]]
const dispatchEnd = Effect.fnUntraced(function* (
  ctx: StripeContext,
  request: EndRequest,
  owner: Agreement,
  sub: Stripe.Subscription,
  { current, owned, applied, detached }: Renewal,
  schedule: Terms,
  anchor?: Date,
): Effect.fn.Return<EndResult, StripeFailure> {
  const cancel = request.action === "cancel";
  const appliedId = applied?.change.target.selectionId;
  const { assignmentId } = request;
  const conflict = new SubscriptionConflict({ selectionId: assignmentId });
  if ((sub.schedule && !owned) || current.cutoff === undefined) return yield* conflict;
  const form = cancel ? "end" : sub.cancel_at_period_end ? "resume" : "clear";
  const nonce = `${assignmentId}.${yield* Random.nextInt}`;
  const reserved = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const row = yield* checkAgreement(ctx, tx, owner);
      const successor = yield* reserveEnd(ctx, tx, request, row.currentAssignment);
      // A retry of End on an applied target must never become a source withdrawal.
      const key = `${form}:${nonce}:${successor?.selectionId ?? ""}${appliedId ? `:${appliedId}` : ""}`;
      const next = yield* updateAgreement(ctx, tx, row, {
        pendingMutation: key,
        ...(anchor && { replacementAnchorAt: anchor }),
        ...(detached && { stripeSubscriptionScheduleId: null }),
      });
      return {
        key,
        withdrawOnRefusal: successor?.withdrawOnRefusal,
        binding: next,
      };
    }),
  );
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
    (options) => ctx.stripe.subscriptions.update(owner.stripeSubscriptionId, params, options),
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
  const accepted = yield* Effect.result(
    verifyRenewal(ctx, observed, latest, schedule, response).pipe(
      Effect.mapError(() => new SubscriptionUnknown()),
      Effect.flatMap((after) =>
        after.owned?.current.end_date !== phaseEnd
          ? Effect.fail(new SubscriptionUnknown())
          : recordEnd(ctx, request, after.current),
      ),
    ),
  );
  if (accepted._tag === "Success") return accepted.success;
  const changed = yield* restrictAgreement(ctx, observed);
  return { outcome: "unknown", changed, failure: accepted.failure };
});

// @lat: [[subscription#Cancel and move to Free]]
function recordEnd(
  ctx: StripeContext,
  request: EndRequest,
  observation: Observation,
  detached = false,
  pendingAnchor?: Date,
) {
  const intent = confirmedIntent(observation);
  return billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      yield* checkAgreement(ctx, tx, observation.binding);
      const result = yield* acceptEnd(ctx, tx, request, {
        cutoff: observation.cutoff,
        terminated: observation.status === "canceled",
        eligibility: observation.eligibility,
        confirmFreeId: intent.confirmFreeId,
      });
      yield* persistAgreement(ctx, tx, observation, { ...intent, detached, pendingAnchor });
      return result;
    }),
  );
}

// @lat: [[stripe#Subscription operations]]
export const verifyRenewal = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  sub: Stripe.Subscription,
  terms: Terms,
  response?: Stripe.SubscriptionSchedule,
) {
  const { binding } = observation;
  const unknown = new SubscriptionUnknown();
  if (observation.status === "canceled") return yield* unknown;
  const pending = binding.mutation;
  const owned = sub.schedule ? yield* ownedSchedule(ctx, binding, sub, response) : undefined;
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
  const change = scheduled && (yield* inspectChange(observation, sub, scheduled, owned));
  const applied = change?.application ? change : undefined;
  const appliedId = applied?.change.target.selectionId;
  const current = change?.observation ?? observation;
  const { cutoff } = current;
  if (pending?.action === "schedule") {
    if (!appliedId || appliedId !== pending.selectionId || cutoff !== null) return yield* unknown;
  } else if (pending && (pending.action !== action || pending.appliedId !== appliedId))
    return yield* unknown;
  if (!scheduled && singleItem(sub, source)?.id !== binding.stripeSubscriptionItemId)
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
