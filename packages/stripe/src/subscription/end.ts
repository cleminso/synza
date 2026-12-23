/* Confirm End or clearance without repeating an uncertain Stripe update. */
import { DateTime, Effect, Random, Redacted, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptAgreement,
  acceptChange,
  acceptEnd,
  admitEnd,
  billingTransaction,
  reserveBoundEnd,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "synza/provider";
import type { EndProvider, EndRequest } from "synza/provider";

import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";

import {
  bindingFor,
  changeTerms,
  selectionTerms,
  checkBinding,
  confirmedIntent,
  detachedSchedule,
  mutation,
  observe,
  persistAgreement,
  recordAgreement,
  restrictAgreement,
  restriction,
} from "./agreement.ts";
import type { Binding, Observation } from "./agreement.ts";
import {
  appliedTerms,
  matchesFinalPhase,
  ownedSchedule,
  scheduledTerms,
  updatedSubscription,
  updateSchedule,
} from "./change.ts";
import type { Change } from "./change.ts";
import { retrieveSubscription } from "./discovery.ts";
import { dispatchMutation } from "./requests.ts";
import { matchesFuture, scheduleUpdate, singleItem } from "./schedule.ts";
import { pendingUpgrade, verifyUpgrade, recordUpgrade } from "./upgrade.ts";

// @lat: [[subscription#Subscription command decisions]]
export function endProvider(ctx: StripeContext): EndProvider<StripeFailure> {
  return Effect.fnUntraced(function* (tx, request) {
    const binding = yield* bindingFor(tx, ctx, { currentAssignmentId: request.assignmentId });
    if (!binding) return yield* new SubscriptionConflict({ selectionId: request.assignmentId });
    const pending = mutation(binding.row.pendingMutation);
    const recovering =
      pending?.action === "schedule" && request.action === "cancel" && !request.freeVersionId;
    const unresolved =
      pending?.action === "cancel" || pending?.action === "resume" ? pending.action : undefined;
    if (pending && !unresolved && !recovering) return yield* new SubscriptionUnknown();
    const admission = yield* admitEnd(request, binding.source, unresolved);
    if (admission === "noop")
      return { execute: () => Effect.succeed({ outcome: "accepted" } as const) };
    const replacement = binding.row.replacementSubscriptionId
      ? yield* changeTerms(tx, ctx, binding, binding.row.replacementSubscriptionId)
      : undefined;
    const selectionId = recovering ? pending.selectionId : request.scheduledChangeId;
    const terms =
      replacement && binding.row.stripeSubscriptionScheduleId && !selectionId
        ? Result.succeed({ source: replacement.source, scheduled: undefined })
        : yield* Effect.result(endTerms(tx, ctx, binding, selectionId));
    return {
      execute: (notify: (id: string) => Effect.Effect<void>) =>
        confirm(ctx, binding, request, notify, replacement, terms),
    };
  });
}

export const endTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  binding: Binding,
  selection?: string | Change,
) {
  if (!binding.row.stripeSubscriptionScheduleId) {
    if (selection) return yield* new SubscriptionUnknown();
    return;
  }
  const scheduled =
    typeof selection === "string" ? yield* scheduledTerms(tx, ctx, binding) : selection;
  if (typeof selection === "string" && scheduled?.target.selectionId !== selection)
    return yield* new SubscriptionUnknown();
  const source = scheduled?.source ?? (yield* selectionTerms(tx, ctx, binding.source.id));
  return { source, scheduled };
});
type Terms = Effect.Success<ReturnType<typeof endTerms>>;

// @lat: [[stripe#Subscription operations]]
const confirm = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Binding,
  request: EndRequest,
  notify: (id: string) => Effect.Effect<void>,
  replacement: Effect.Success<ReturnType<typeof changeTerms>> | undefined,
  terms: Result.Result<Terms, StripeFailure>,
) {
  const { action } = request;
  const { pendingMutation } = binding.row;
  const cancel = action === "cancel";
  // The stored cutoff cannot distinguish explicit cancellation from period end or Schedule control.
  const sub = yield* retrieveSubscription(ctx.stripe, binding.subscriptionId, "terms").pipe(
    // @lat: [[boundaries#Failures and diagnostics]]
    Effect.mapError((cause) =>
      pendingMutation ? new SubscriptionUnknown({ cause: Redacted.make(cause) }) : cause,
    ),
  );
  const observed = yield* observe(ctx, binding, sub);
  if (observed.status === "canceled") return yield* finish(ctx, observed, request);
  // @lat: [[stripe#Subscription operations]]
  const pendingPayment = replacement && pendingUpgrade(binding, sub, replacement);
  const retain = () => restrictAgreement(ctx, observed, notify, pendingPayment?.anchor);
  const schedule = yield* Effect.fromResult(terms).pipe(Effect.tapError(retain));
  if (pendingPayment && sub.schedule) {
    yield* retain();
    return yield* new SubscriptionConflict({ selectionId: binding.source.id });
  }
  const evidence = yield* verifyEnd(ctx, observed, sub, action, schedule).pipe(
    Effect.tapError(retain),
  );
  const { current, appliedId, confirmed, detached } = evidence;
  if (appliedId) {
    if (request.freeVersionId || (!cancel && !binding.source.accessEndsAt && !pendingMutation)) {
      yield* restrictAgreement(ctx, current, notify);
      return yield* new SubscriptionConflict({ selectionId: binding.source.id });
    }
    request = { ...request, scheduledChangeId: undefined };
  }
  if (confirmed) return yield* finish(ctx, current, request, detached, pendingPayment?.anchor);
  // @lat: [[subscription#Pending payments and unknown outcomes]]
  if (replacement && !pendingPayment) {
    const upgrade = yield* verifyUpgrade(ctx, current, sub, replacement, {
      owned: evidence.owned,
    });
    const result = yield* billingTransaction(ctx.db, (tx) => recordUpgrade(tx, ctx, upgrade));
    if (result.outcome !== "closed")
      return {
        changed: result.changed,
        outcome:
          result.outcome === "activated" || result.outcome === "alreadyActive"
            ? "refused"
            : "unknown",
      } as const;
    if (current.cutoff === undefined || (pendingMutation && !confirmedIntent(current).clear))
      return { changed: result.changed, outcome: "unknown" } as const;
    if (cancel === (current.cutoff !== null))
      return { changed: result.changed, outcome: cancel ? "scheduled" : "accepted" } as const;
    return yield* send(result.binding, result.changed);
  }
  // A repeat that cannot confirm the request must not invalidate the creator's response.
  if (
    pendingMutation &&
    !appliedId &&
    !confirmedIntent(current).clear &&
    !current.eligibility &&
    current.cutoff?.getTime() === binding.source.accessEndsAt?.getTime()
  )
    return yield* new SubscriptionUnknown();
  if (
    !schedule &&
    !sub.schedule &&
    current.cutoff !== undefined &&
    (pendingMutation || cancel === (current.cutoff !== null))
  )
    return yield* finish(ctx, current, request, false, pendingPayment?.anchor);
  // @lat: [[subscription#Renewal and payment failure]]
  // A failed update cannot roll back a verified loss of access.
  // @lat: [[subscription#Resume]]
  // Persist an earlier boundary before clearance, even if it takes effect during dispatch.
  const earlier =
    current.cutoff && binding.source.accessEndsAt && current.cutoff < binding.source.accessEndsAt;
  const recovered = appliedId && pendingMutation ? schedule?.scheduled : undefined;
  if (
    recovered ||
    earlier ||
    (current.eligibility === "ineligible" && binding.source.eligibility !== "ineligible")
  ) {
    const { changed } = yield* billingTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        if (!recovered) return yield* recordAgreement(tx, ctx, restriction(current));
        // Application proves the lost edit. Cancel does not grant or restore access.
        yield* checkBinding(tx, ctx, binding);
        const result = yield* acceptChange(tx, ctx.tables, ctx.catalog, {
          ...recovered,
          state: "applied",
          cutoff: current.cutoff,
          eligibility: current.eligibility,
        });
        yield* persistAgreement(tx, ctx, current, { clear: true });
        return result;
      }),
    );
    const restricted = {
      ...binding,
      row: {
        ...binding.row,
        pendingMutation: null,
        observationRevision: binding.row.observationRevision + 1,
      },
    };
    return yield* send(restricted, changed);
  }
  return yield* send(binding);

  // @lat: [[webhook#When handlers run]]
  // Core reports both changes together. Failure must still report an accepted change.
  function send(owner: Binding, changed?: string) {
    const update = dispatch(ctx, owner, request, sub, {
      schedule,
      evidence,
      pendingAnchor: pendingPayment?.anchor,
      notify: changed ? () => Effect.void : notify,
    });
    return !changed
      ? update
      : update.pipe(
          Effect.onError(() => notify(changed)),
          Effect.map((result) => ({ ...result, changed: result.changed ?? changed })),
        );
  }
});

// @lat: [[stripe#Subscription operations]]
export const verifyEnd = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  sub: Stripe.Subscription,
  action: EndRequest["action"],
  terms: Terms,
  response?: Stripe.SubscriptionSchedule,
) {
  const { binding } = observation;
  const unknown = new SubscriptionUnknown();
  if (observation.status === "canceled") return yield* unknown;
  const pending = mutation(binding.row.pendingMutation);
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
      appliedId: undefined,
    };
  }
  const { scheduled, source } = terms;
  if (
    sub.schedule === undefined ||
    (sub.pending_update !== null &&
      !(binding.row.replacementSubscriptionId && detachedSchedule(binding, sub)))
  )
    return yield* unknown;
  const now = yield* DateTime.nowAsDate;
  const application = scheduled && appliedTerms(observation, sub, scheduled, owned, now);
  const appliedId = application && scheduled?.target.selectionId;
  const current = application?.observation ?? observation;
  const { cutoff } = current;
  if (pending?.action === "schedule") {
    if (!appliedId || appliedId !== pending.selectionId || cutoff !== null) return yield* unknown;
  } else if (pending && (pending.action !== action || pending.appliedId !== appliedId))
    return yield* unknown;
  if (
    !application &&
    (singleItem(sub, source)?.id !== binding.row.stripeSubscriptionItemId ||
      (scheduled && (now >= scheduled.boundary || !owned)))
  )
    return yield* unknown;
  const period = application?.period ?? observation.period;
  if (!period || cutoff === undefined) return yield* unknown;
  const detached = !application && detachedSchedule(binding, sub);
  const cancel = action === "cancel";
  const final = !owned || matchesFinalPhase(owned, cutoff);
  const confirmed = cancel === !!cutoff && final;
  if (owned) {
    const { schedule, current: phase } = owned;
    if (
      phase.end_date * 1000 !== period.currentPeriodEndAt.getTime() ||
      (!application && scheduled && phase.end_date * 1000 !== scheduled.boundary.getTime())
    )
      return yield* unknown;
    if (
      !pending &&
      scheduled &&
      !application &&
      !(cancel && confirmed) &&
      !matchesFuture(schedule, scheduled.target, scheduled.boundary.getTime() / 1000)
    )
      return yield* unknown;
    if ((!scheduled || application) && !final) return yield* unknown;
  } else if (!detached && !application) return yield* unknown;
  if (pending && pending.action !== "schedule" && !confirmed) return yield* unknown;
  return { current, owned, confirmed, detached, appliedId };
});

const dispatch = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Binding,
  request: EndRequest,
  sub: Stripe.Subscription,
  check: {
    schedule: Terms;
    evidence: Effect.Success<ReturnType<typeof verifyEnd>>;
    pendingAnchor: Date | undefined;
    notify: (id: string) => Effect.Effect<void>;
  },
) {
  const { owned, detached, appliedId, current } = check.evidence;
  const { assignmentId } = request;
  const cancel = request.action === "cancel";
  const conflict = new SubscriptionConflict({ selectionId: assignmentId });
  if ((sub.schedule && !owned) || current.cutoff === undefined) return yield* conflict;
  const form = cancel ? "end" : sub.cancel_at_period_end ? "resume" : "clear";
  const nonce = `${assignmentId}.${yield* Random.nextInt}`;
  const reserved = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* checkBinding(tx, ctx, binding);
      const successor = yield* reserveBoundEnd(
        tx,
        ctx.tables,
        request,
        current.currentAssignment ?? undefined,
      );
      // A retry of End on an applied target must never become a source withdrawal.
      const key = `${form}:${nonce}:${successor?.selectionId ?? ""}${appliedId ? `:${appliedId}` : ""}`;
      const changes = {
        pendingMutation: key,
        ...(check.pendingAnchor && { replacementAnchorAt: check.pendingAnchor }),
        ...(detached && { stripeSubscriptionScheduleId: null }),
      };
      yield* tx.update(ctx.tables.synza_stripe_subscription, binding.row.id, changes);
      return {
        key,
        withdrawOnRefusal: successor?.withdrawOnRefusal,
        binding: { ...binding, row: { ...binding.row, ...changes } },
      };
    }),
  );
  if (owned) {
    const params = scheduleUpdate(owned.current, request.action);
    const result = yield* updateSchedule(ctx, owned.schedule.id, params, reserved.key);
    if (!result) return yield* new SubscriptionUnknown();
    const latest = yield* updatedSubscription(ctx, reserved.binding, result);
    return yield* acceptResponse(latest, result);
  }
  const params = form === "clear" ? { cancel_at: "" as const } : { cancel_at_period_end: cancel };
  const result = yield* dispatchMutation(
    ctx.stripe,
    reserved.key,
    (options) => ctx.stripe.subscriptions.update(binding.subscriptionId, params, options),
    "parameter_invalid_empty",
  ).pipe(Effect.mapError((cause) => new SubscriptionUnknown({ cause: Redacted.make(cause) })));
  if (result === null) {
    yield* billingTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        yield* checkBinding(tx, ctx, reserved.binding);
        if (reserved.withdrawOnRefusal)
          yield* acceptAgreement(tx, ctx.tables, ctx.catalog, reserved.withdrawOnRefusal);
        yield* tx.update(ctx.tables.synza_stripe_subscription, binding.row.id, {
          pendingMutation: null,
        });
      }),
    );
    return yield* conflict;
  }
  return yield* acceptResponse(result);

  function* acceptResponse(latest: Stripe.Subscription, response?: Stripe.SubscriptionSchedule) {
    const verified = yield* observe(ctx, reserved.binding, latest);
    if (verified.status === "canceled" || !check.schedule || detached)
      return yield* finish(ctx, verified, request);
    return yield* verifyEnd(ctx, verified, latest, request.action, check.schedule, response).pipe(
      Effect.mapError(() => new SubscriptionUnknown()),
      Effect.flatMap((after) =>
        after.owned?.current.end_date !== owned?.current.end_date
          ? Effect.fail(new SubscriptionUnknown())
          : finish(ctx, after.current, request),
      ),
      Effect.tapError(() => restrictAgreement(ctx, verified, check.notify)),
    );
  }
});

const finish = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  request: EndRequest,
  detached = false,
  pendingAnchor?: Date,
) {
  const intent = confirmedIntent(observation);
  return yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      yield* checkBinding(tx, ctx, observation.binding);
      const result = yield* acceptEnd(tx, ctx.tables, ctx.catalog, request, {
        cutoff: observation.cutoff,
        terminated: observation.status === "canceled",
        eligibility: observation.eligibility,
        confirmFreeId: intent.confirmFreeId,
      });
      yield* persistAgreement(tx, ctx, observation, { ...intent, detached, pendingAnchor });
      return result;
    }),
  );
});
