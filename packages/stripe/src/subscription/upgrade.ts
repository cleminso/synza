/* Update one bound Stripe item and reconcile only the authorized replacement. */
import { Effect, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptUpgrade,
  reserveChange,
  refuseChange,
  billingTransaction,
  PaymentRequired,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "synza/provider";
import type {
  ReplacementEvidence,
  SubscriptionTerms,
  StripeAuthenticationAction,
  UpgradeProvider,
  PaidChange,
} from "synza/provider";

import { resolveInvoicePayment } from "#invoice/payment.ts";
import { paymentPreference } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";
import { id, validId } from "#setup/read.ts";

import {
  readAgreement,
  readPaidChange,
  checkAgreement,
  checkInvoiceClaim,
  confirmedIntent,
  detachedSchedule,
  instant,
  itemPeriod,
  observe,
  ownedSchedule,
  restrictAgreement,
  restriction,
  validateAgreement,
  updateAgreement,
} from "./agreement.ts";
import type { Agreement, Observation } from "./agreement.ts";
import { retrieveInvoice, retrieveSubscription } from "./discovery.ts";
import { dispatchMutation, unknownOutcome } from "./requests.ts";
import { matchesFinalPhase, matchesTerms, singleItem } from "./schedule.ts";

// @lat: [[subscription#Pending payments and unknown outcomes]]
export function upgradeProvider(
  ctx: StripeContext,
): UpgradeProvider<StripeAuthenticationAction, StripeFailure> {
  return Effect.fnUntraced(function* (tx, request, current) {
    const { binding, existing } = yield* readPaidChange(ctx, tx, request, current);
    if (
      binding.replacementSubscriptionId !== (existing?.selectionId ?? null) ||
      (!existing && (binding.mutation || binding.replacementInvoiceId))
    )
      return yield* new SubscriptionUnknown();
    return Effect.gen(function* () {
      const { source } = request;
      const sub = yield* retrieveSubscription(
        ctx.stripe,
        binding.stripeSubscriptionId,
        existing ? "payment" : "upgrade",
      ).pipe(Effect.mapError((error) => (existing ? unknownOutcome(error) : error)));
      const observation = yield* observe(ctx, binding, sub);
      if (existing)
        return yield* finish(ctx, observation, sub, { source, target: existing }, "continuation");
      const conflict = new SubscriptionConflict({ selectionId: source.selectionId });
      if (
        observation.status !== "active" ||
        !observation.period ||
        observation.cutoff !== null ||
        sub.pending_update !== null ||
        sub.pause_collection ||
        !boundItem(binding, sub, source)
      ) {
        return {
          changed: yield* restrictAgreement(ctx, observation),
          payment: Effect.fail(conflict),
        };
      }
      const detached = yield* upgradeSchedule(ctx, binding, sub);
      yield* checkPaymentRoute(ctx, binding, sub);
      const reserved = yield* billingTransaction(ctx.db, (tx) =>
        reserveUpgrade(ctx, tx, observation, request, detached),
      );
      const result = yield* dispatch(ctx.stripe, reserved.binding, reserved.target);
      if (!result) {
        yield* billingTransaction(ctx.db, (tx) =>
          rejectUpgrade(ctx, tx, reserved.binding, source, reserved.target),
        );
        return yield* conflict;
      }
      const current = yield* observe(ctx, reserved.binding, result);
      return yield* finish(ctx, current, result, { source, target: reserved.target }, "dispatch");
    });
  });
}

const checkPaymentRoute = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Agreement,
  sub: Stripe.Subscription,
) {
  // @lat: [[stripe#Payment route selection]]
  const method = sub.default_payment_method;
  if (
    sub.default_source ||
    (method &&
      (typeof method === "string" ||
        method.object !== "payment_method" ||
        method.type !== "card" ||
        id(method.customer) !== binding.stripeCustomerMapping.stripeCustomerId ||
        !validId(method.id)))
  )
    return yield* new PaymentRequired({});
  if (!method) {
    const preference = yield* paymentPreference(
      ctx.stripe,
      binding.stripeCustomerMapping.stripeCustomerId,
    );
    if (!preference.card || preference.default_source !== null)
      return yield* new PaymentRequired({});
  }
});

const reserveUpgrade = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  observation: Observation,
  request: PaidChange,
  detached: boolean,
) {
  const current = yield* checkAgreement(ctx, tx, observation.binding);
  const target = yield* reserveChange(ctx, tx, { ...request, timing: "immediate" });
  const binding = yield* updateAgreement(ctx, tx, current, {
    ...(detached && { stripeSubscriptionScheduleId: null }),
    ...observation.period,
    replacementSubscriptionId: target.selectionId,
  });
  return { target, binding };
});

const rejectUpgrade = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  binding: Agreement,
  source: SubscriptionTerms,
  target: SubscriptionTerms,
) {
  const current = yield* checkAgreement(ctx, tx, binding);
  yield* refuseChange(ctx, tx, source, target);
  yield* updateAgreement(ctx, tx, current, { replacementSubscriptionId: null });
});

// @lat: [[stripe#Verification by operation]]
function dispatch(stripe: Stripe, binding: Agreement, target: SubscriptionTerms) {
  return dispatchMutation(
    stripe,
    `upgrade:${target.selectionId}`,
    (request) =>
      stripe.subscriptions.update(
        binding.stripeSubscriptionId,
        {
          items: [{ id: binding.stripeSubscriptionItemId!, price: target.priceId, quantity: 1 }],
          metadata: { synza_subscription_id: target.selectionId },
          billing_cycle_anchor: { type: "now" },
          proration_behavior: "always_invoice",
          payment_behavior: "pending_if_incomplete",
          expand: ["latest_invoice.payments"],
        },
        request,
      ),
    ["items[0][price]"],
  ).pipe(Effect.mapError(unknownOutcome));
}

type Upgrade = Pick<ReplacementEvidence, "source" | "target">;
type OwnedSchedule = Effect.Success<ReturnType<typeof ownedSchedule>>;
type Verification =
  | { readonly kind: "dispatch" }
  | { readonly kind: "continuation" }
  | { readonly kind: "delivery"; readonly adjustment: string | undefined }
  | { readonly kind: "lifecycle" }
  | { readonly kind: "end"; readonly owned: OwnedSchedule | undefined };

// @lat: [[stripe#Subscription operations]]
const upgradeSchedule = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Agreement,
  sub: Stripe.Subscription,
  verified?: OwnedSchedule,
) {
  if (detachedSchedule(binding, sub)) return true;
  if (!binding.stripeSubscriptionScheduleId && !sub.schedule) return false;
  const owned = verified ?? (yield* ownedSchedule(ctx, binding, sub));
  // A direct update can split the phase without moving the release boundary.
  if (!matchesFinalPhase(owned, null))
    return yield* new SubscriptionConflict({ selectionId: binding.currentAssignment.id });
  return false;
});

const finish = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  sub: Stripe.Subscription,
  terms: Upgrade,
  kind: "dispatch" | "continuation",
) {
  const evidence = yield* verifyUpgrade(ctx, observation, sub, terms, { kind });
  const result = yield* billingTransaction(ctx.db, (tx) => recordUpgrade(ctx, tx, evidence));
  // @lat: [[webhook#When handlers run]]
  return { changed: result.changed, payment: paymentState(ctx, result.outcome, evidence) };
});

type UpgradeEvidence = Effect.Success<ReturnType<typeof verifyUpgrade>>;

function paymentState(
  ctx: StripeContext,
  outcome: Effect.Success<ReturnType<typeof recordUpgrade>>["outcome"],
  { failure, invoice, facts, observation }: UpgradeEvidence,
) {
  if (outcome === "activated" || outcome === "alreadyActive")
    return Effect.succeed({ status: "active" } as const);
  if (failure)
    return Effect.fail(failure instanceof SubscriptionUnknown ? failure : unknownOutcome(failure));
  if (outcome === "unknown") return Effect.fail(new SubscriptionUnknown());
  if (outcome === "closed") return Effect.succeed({ status: "closed" } as const);
  if (invoice && facts.payment === "outstanding")
    return resolveInvoicePayment(
      ctx.stripe,
      invoice,
      observation.binding.stripeCustomerMapping.stripeCustomerId,
    ).pipe(Effect.mapError(unknownOutcome));
  return Effect.succeed({ status: "pending" } as const);
}

function boundItem(binding: Agreement, sub: Stripe.Subscription, terms?: SubscriptionTerms) {
  const item = singleItem(sub, terms);
  if (validId(binding.stripeSubscriptionItemId) && item?.id === binding.stripeSubscriptionItemId)
    return item;
}

// @lat: [[stripe#Verification by operation]]
function resetAnchor(row: Agreement, seconds: number | null) {
  const anchor = instant(seconds);
  const { currentPeriodStartAt, currentPeriodEndAt, replacementAnchorAt } = row;
  if (
    anchor &&
    currentPeriodStartAt &&
    anchor > currentPeriodStartAt &&
    currentPeriodEndAt &&
    anchor < currentPeriodEndAt &&
    (!replacementAnchorAt || anchor.getTime() === replacementAnchorAt.getTime())
  )
    return anchor;
}

// @lat: [[stripe#Subscription operations]]
export function pendingUpgrade(
  binding: Agreement,
  sub: Stripe.Subscription,
  { source, target }: Upgrade,
) {
  const update = sub.pending_update;
  const items = update?.subscription_items;
  const item = items?.[0];
  if (
    update?.metadata?.synza_subscription_id !== target.selectionId ||
    items?.length !== 1 ||
    item?.id !== binding.stripeSubscriptionItemId ||
    item?.price?.id !== target.priceId ||
    item.quantity !== 1 ||
    (item.subscription !== undefined && item.subscription !== sub.id) ||
    !boundItem(binding, sub, source)
  )
    return;
  const anchor = resetAnchor(binding, update.billing_cycle_anchor);
  if (anchor || update.billing_cycle_anchor === null) return { anchor };
}

// @lat: [[stripe#Operation identity and correlation]]
export const verifyUpgrade = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  sub: Stripe.Subscription,
  terms: Upgrade,
  verification: Verification,
) {
  const { kind } = verification;
  const { binding, status } = observation;
  const { source, target } = terms;
  const item = sub.pending_update === null ? boundItem(binding, sub) : undefined;
  const period = observation.period ?? itemPeriod(item);
  // Renewal advances the item period, not the upgrade's reset anchor.
  const anchor = resetAnchor(binding, sub.billing_cycle_anchor);
  const applied =
    item &&
    sub.metadata?.synza_subscription_id === target.selectionId &&
    matchesTerms(sub, item, target) &&
    period &&
    anchor &&
    anchor <= period.currentPeriodStartAt &&
    (kind !== "dispatch" || anchor.getTime() === period.currentPeriodStartAt.getTime());
  // End handles a matching pending update before it requests reconciliation.
  const pending =
    sub.pending_update && kind !== "end" ? pendingUpgrade(binding, sub, terms) : undefined;
  // A release delivery can already have accepted this update before its response arrives.
  // Keep inconclusive Schedule evidence on the ordinary replacement replay path.
  const schedule = yield* Effect.result(
    upgradeSchedule(ctx, binding, sub, kind === "end" ? verification.owned : undefined),
  );
  const current = schedule._tag === "Failure" ? restriction(observation) : observation;
  const application: ReplacementEvidence["application"] =
    schedule._tag === "Failure"
      ? "unknown"
      : applied
        ? "applied"
        : pending
          ? "pending"
          : item && matchesTerms(sub, item, source)
            ? "absent"
            : "unknown";
  const adjustment =
    schedule._tag === "Failure"
      ? Result.fail(unknownOutcome(schedule.failure))
      : application === "unknown"
        ? Result.fail(new SubscriptionUnknown())
        : yield* Effect.result(
            verifyAdjustment(ctx, binding, sub, target, verification, application),
          );
  const verified = Result.getOrUndefined(adjustment);
  const facts: ReplacementEvidence = {
    source,
    target,
    application,
    payment: verified?.payment ?? "unverified",
    eligibility:
      status === "active" ? "eligible" : status === "trialing" ? "trial" : observation.eligibility,
    cutoff: current.cutoff,
    cleared: !!confirmedIntent(current).clear,
    terminated: status === "canceled",
  };
  return {
    pendingAnchor: pending?.anchor,
    observation: current,
    detached: schedule._tag === "Success" && schedule.success,
    facts,
    invoice: verified?.invoice,
    failure: adjustment._tag === "Failure" ? adjustment.failure : undefined,
  };
});

const verifyAdjustment = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Agreement,
  sub: Stripe.Subscription,
  target: SubscriptionTerms,
  verification: Verification,
  application: Exclude<ReplacementEvidence["application"], "unknown">,
) {
  const { kind } = verification;
  // @lat: [[stripe#Verification by operation#Lifecycle changes]]
  // A matching pending update proves the source is still current. No payment read is needed.
  if (kind === "lifecycle" && application === "pending") return;
  const latest = sub.latest_invoice;
  // Only the immediate response proves application outside paused resumption without a payment read.
  if (
    application === "applied" &&
    kind === "dispatch" &&
    sub.status === "active" &&
    !sub.pause_collection &&
    (typeof latest !== "object" || !latest || latest.status === "paid")
  )
    return { payment: "paid", invoice: undefined } as const;

  const adjustment = kind === "delivery" ? verification.adjustment : undefined;
  const retained = binding.replacementInvoiceId;
  const reference = retained ?? adjustment ?? id(latest);
  if (retained && adjustment && adjustment !== retained) return yield* new SubscriptionUnknown();
  if (!validId(reference)) return yield* new SubscriptionUnknown();
  const invoice =
    typeof latest === "object" && latest?.id === reference
      ? latest
      : yield* retrieveInvoice(
          ctx.stripe,
          reference,
          kind !== "dispatch" && kind !== "continuation",
        );
  const parent = invoice?.parent?.subscription_details;
  if (
    invoice?.object !== "invoice" ||
    invoice.id !== reference ||
    invoice.id === binding.stripeInvoiceId ||
    invoice.billing_reason !== "subscription_update" ||
    id(invoice.customer) !== binding.stripeCustomerMapping.stripeCustomerId ||
    invoice.currency !== target.currency ||
    invoice.parent?.type !== "subscription_details" ||
    !parent ||
    id(parent.subscription) !== sub.id ||
    (parent.metadata?.synza_subscription_id &&
      parent.metadata.synza_subscription_id !== target.selectionId) ||
    (!retained &&
      (!invoice.status_transitions?.finalized_at ||
        parent.metadata?.synza_subscription_id !== target.selectionId))
  )
    return yield* new SubscriptionUnknown();
  if (invoice.status === "paid") return { invoice, payment: "paid" } as const;
  if (invoice.status === "open" || invoice.status === "draft")
    return { invoice, payment: "outstanding" } as const;
  if (invoice.status === "void" && application === "absent")
    return { invoice, payment: "void" } as const;
  return yield* new SubscriptionUnknown();
});

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const recordUpgrade = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  evidence: UpgradeEvidence,
  startInvoiceId?: string,
) {
  const { facts, observation } = evidence;
  const invoiceId = evidence.invoice?.id;
  const { binding, status, period, endedAt } = observation;
  // A webhook can already have accepted this target. Never write a stale observation on replay.
  const current = yield* readAgreement(ctx, tx, binding.stripeSubscriptionId);
  const result = yield* acceptUpgrade(ctx, tx, facts);
  if (result.outcome === "alreadyActive") {
    if (startInvoiceId && current?.stripeInvoiceId !== startInvoiceId)
      return yield* new SubscriptionUnknown();
    return result;
  }
  const row = yield* validateAgreement(binding, current);
  // @lat: [[stripe#Operation identity and correlation]]
  // The original Start and the adjustment cannot claim the same Invoice.
  if (startInvoiceId && startInvoiceId === invoiceId) return yield* new SubscriptionUnknown();
  if (startInvoiceId) yield* checkInvoiceClaim(ctx, tx, row.stripeInvoiceId, startInvoiceId);
  if (invoiceId) yield* checkInvoiceClaim(ctx, tx, row.replacementInvoiceId, invoiceId);
  const activated = result.outcome === "activated";
  const resolved = activated || result.outcome === "closed";
  const next = yield* updateAgreement(ctx, tx, row, {
    ...(startInvoiceId && { stripeInvoiceId: startInvoiceId }),
    ...(evidence.detached && { stripeSubscriptionScheduleId: null }),
    ...(activated && { currentAssignmentId: result.assignmentId }),
    ...(resolved
      ? { replacementSubscriptionId: null, replacementInvoiceId: null, replacementAnchorAt: null }
      : {
          ...(invoiceId && { replacementInvoiceId: invoiceId }),
          ...(evidence.pendingAnchor && { replacementAnchorAt: evidence.pendingAnchor }),
        }),
    status,
    ...((resolved || facts.application === "pending") && period),
    ...(endedAt && { endedAt }),
    ...(facts.cleared && { pendingMutation: null }),
  });
  return { ...result, binding: next };
});
