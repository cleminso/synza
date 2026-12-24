/* Update one bound Stripe item and reconcile only the authorized replacement. */
import { Effect, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptUpgrade,
  independentFacts,
  reserveChange,
  refuseChange,
  billingTransaction,
  PaymentRequired,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "synza/provider";
import type {
  UpgradeOutcome,
  AdjustmentEvidence,
  VersionedSubscription,
  PricedSubscription,
  RecurringPrice,
  StripeAuthenticationAction,
  UpgradeProvider,
} from "synza/provider";

import { resolveInvoicePayment } from "#invoice/payment.ts";
import { paymentPreference } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";
import { id, validId } from "#setup/read.ts";

import {
  readAgreement,
  checkAgreement,
  checkInvoiceClaim,
  confirmedIntent,
  detachedSchedule,
  instant,
  itemPeriod,
  observe,
  ownedSchedule,
  restrictAgreement,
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
  return Effect.fnUntraced(function* (source, sourcePrice, target, pending) {
    const binding = yield* billingTransaction(ctx.db, (tx) => readAgreement(ctx, tx, source));
    if (
      !binding ||
      source.endedAt ||
      binding.replacementSubscriptionId !== (pending?.id ?? null) ||
      (!pending && (binding.mutation || binding.replacementInvoiceId))
    )
      return yield* new SubscriptionUnknown();
    const sub = yield* retrieveSubscription(
      ctx.stripe,
      binding.stripeSubscriptionId,
      pending ? "payment" : "upgrade",
    ).pipe(Effect.mapError((error) => (pending ? unknownOutcome(error) : error)));
    const observation = yield* observe(ctx, binding, sub);
    const original = { row: source, price: sourcePrice };
    if (pending)
      return yield* completeUpgrade(
        ctx,
        observation,
        sub,
        { source: original, target: { row: pending, price: target } },
        "continuation",
      );
    const conflict = new SubscriptionConflict({ selectionId: source.id });
    if (
      observation.status !== "active" ||
      !observation.period ||
      observation.cutoff !== null ||
      sub.pending_update !== null ||
      sub.pause_collection ||
      !boundItem(binding, sub, sourcePrice)
    ) {
      return { changed: yield* restrictAgreement(ctx, observation), result: Result.fail(conflict) };
    }
    const detached = yield* upgradeSchedule(ctx, binding, sub);
    yield* checkPaymentRoute(ctx, binding, sub);
    const reserved = yield* billingTransaction(ctx.db, (tx) =>
      reserveUpgrade(ctx, tx, observation, source, sourcePrice, target, detached),
    );
    const replacement = { row: reserved.row, price: target };
    if (reserved.kind === "continue") {
      const latest = yield* retrieveSubscription(
        ctx.stripe,
        reserved.binding.stripeSubscriptionId,
        "payment",
      ).pipe(Effect.mapError(unknownOutcome));
      return yield* completeUpgrade(
        ctx,
        yield* observe(ctx, reserved.binding, latest),
        latest,
        { source: original, target: replacement },
        "continuation",
      );
    }
    const result = yield* dispatch(ctx.stripe, reserved.binding, replacement);
    if (!result) {
      yield* billingTransaction(ctx.db, (tx) =>
        rejectUpgrade(ctx, tx, reserved.binding, original, replacement),
      );
      return yield* conflict;
    }
    return yield* completeUpgrade(
      ctx,
      yield* observe(ctx, reserved.binding, result),
      result,
      { source: original, target: replacement },
      "dispatch",
    );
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
  source: VersionedSubscription,
  sourcePrice: RecurringPrice,
  target: RecurringPrice,
  detached: boolean,
) {
  const current = yield* checkAgreement(ctx, tx, observation.binding);
  const reservation = yield* reserveChange(
    ctx,
    tx,
    source,
    sourcePrice,
    target,
    observation.condition,
  );
  if (reservation.kind === "continue") {
    if (current.replacementSubscriptionId !== reservation.row.id)
      return yield* new SubscriptionUnknown();
    return { ...reservation, binding: current };
  }
  const binding = yield* updateAgreement(ctx, tx, current, {
    ...(detached && { stripeSubscriptionScheduleId: null }),
    ...observation.period,
    replacementSubscriptionId: reservation.row.id,
  });
  return { ...reservation, binding };
});

const rejectUpgrade = Effect.fnUntraced(function* (
  ctx: StripeContext,
  tx: JazzTransaction,
  binding: Agreement,
  source: PricedSubscription,
  target: PricedSubscription,
) {
  const current = yield* checkAgreement(ctx, tx, binding);
  yield* refuseChange(ctx, tx, source, target);
  yield* updateAgreement(ctx, tx, current, { replacementSubscriptionId: null });
});

// @lat: [[stripe#Verification by operation]]
function dispatch(stripe: Stripe, binding: Agreement, target: PricedSubscription) {
  return dispatchMutation(
    stripe,
    `upgrade:${target.row.id}`,
    (request) =>
      stripe.subscriptions.update(
        binding.stripeSubscriptionId,
        {
          items: [
            { id: binding.stripeSubscriptionItemId!, price: target.price.priceId, quantity: 1 },
          ],
          metadata: { synza_subscription_id: target.row.id },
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

type Upgrade = { readonly source: PricedSubscription; readonly target: PricedSubscription };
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

const completeUpgrade = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  sub: Stripe.Subscription,
  terms: Upgrade,
  kind: "dispatch" | "continuation",
): Effect.fn.Return<UpgradeOutcome<StripeAuthenticationAction, StripeFailure>, StripeFailure> {
  const evidence = yield* verifyUpgrade(ctx, observation, sub, terms, { kind });
  const { changed, outcome } = yield* billingTransaction(ctx.db, (tx) =>
    recordUpgrade(ctx, tx, evidence),
  );
  // @lat: [[webhook#When handlers run]]
  const { failure, invoice, payment } = evidence;
  if (outcome === "activated" || outcome === "alreadyActive")
    return { changed, result: Result.succeed("accepted") };
  if (failure)
    return {
      changed,
      result: Result.fail(
        failure instanceof SubscriptionUnknown ? failure : unknownOutcome(failure),
      ),
    };
  if (outcome === "unknown") return { changed, result: Result.fail(new SubscriptionUnknown()) };
  if (outcome === "closed") return { changed, result: Result.fail(new PaymentRequired({})) };
  if (invoice && payment === "outstanding") {
    const readInteraction = resolveInvoicePayment(
      ctx.stripe,
      invoice,
      observation.binding.stripeCustomerMapping.stripeCustomerId,
    ).pipe(Effect.mapError(unknownOutcome));
    if (changed) return { changed, readInteraction };
    return { changed, result: yield* Effect.result(readInteraction) };
  }
  return { changed, result: Result.succeed({ status: "pending" }) };
});

type UpgradeEvidence = Effect.Success<ReturnType<typeof verifyUpgrade>>;

function boundItem(binding: Agreement, sub: Stripe.Subscription, terms?: RecurringPrice) {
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
    update?.metadata?.synza_subscription_id !== target.row.id ||
    items?.length !== 1 ||
    item?.id !== binding.stripeSubscriptionItemId ||
    item?.price?.id !== target.price.priceId ||
    item.quantity !== 1 ||
    (item.subscription !== undefined && item.subscription !== sub.id) ||
    !boundItem(binding, sub, source.price)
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
  const { binding } = observation;
  const { source, target } = terms;
  const item = sub.pending_update === null ? boundItem(binding, sub) : undefined;
  const period = observation.period ?? itemPeriod(item);
  // Renewal advances the item period, not the upgrade's reset anchor.
  const anchor = resetAnchor(binding, sub.billing_cycle_anchor);
  const applied =
    item &&
    sub.metadata?.synza_subscription_id === target.row.id &&
    matchesTerms(sub, item, target.price) &&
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
  const application: AdjustmentEvidence["application"] =
    schedule._tag === "Failure"
      ? "unknown"
      : applied
        ? "applied"
        : pending
          ? "pending"
          : item && matchesTerms(sub, item, source.price)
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
  // An unverified Schedule cannot prove clearance or extend a cutoff.
  const cleared =
    schedule._tag === "Success" || observation.terminated
      ? !!confirmedIntent(observation)?.clear
      : binding.mutation?.action === "cancel" &&
        !!independentFacts(binding.currentAssignment, observation)?.cutoff;
  return {
    terms,
    application,
    payment: verified?.payment ?? ("unverified" as const),
    cleared,
    pendingAnchor: pending?.anchor,
    observation,
    detached: schedule._tag === "Success" && schedule.success,
    invoice: verified?.invoice,
    failure: adjustment._tag === "Failure" ? adjustment.failure : undefined,
  };
});

const verifyAdjustment = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Agreement,
  sub: Stripe.Subscription,
  target: PricedSubscription,
  verification: Verification,
  application: Exclude<AdjustmentEvidence["application"], "unknown">,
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
    invoice.currency !== target.price.currency ||
    invoice.parent?.type !== "subscription_details" ||
    !parent ||
    id(parent.subscription) !== sub.id ||
    (parent.metadata?.synza_subscription_id &&
      parent.metadata.synza_subscription_id !== target.row.id) ||
    (!retained &&
      (!invoice.status_transitions?.finalized_at ||
        parent.metadata?.synza_subscription_id !== target.row.id))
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
  const { terms, observation } = evidence;
  const invoiceId = evidence.invoice?.id;
  const { binding, status, period, endedAt } = observation;
  // A webhook can already have accepted this target. Never write a stale observation on replay.
  const current = yield* readAgreement(ctx, tx, binding.stripeSubscriptionId);
  const result = yield* acceptUpgrade(ctx, tx, terms.source, terms.target, observation, evidence);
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
    ...((resolved || evidence.application === "pending") && period),
    ...(endedAt && { endedAt }),
    ...(evidence.cleared && { pendingMutation: null }),
  });
  return { ...result, binding: next };
});
