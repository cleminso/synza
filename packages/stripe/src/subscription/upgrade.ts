/* Update one bound Stripe item and reconcile only the authorized replacement. */
import { Effect, Option, Redacted } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  acceptReplacement,
  acceptUpgrade,
  billingTransaction,
  PaymentRequired,
  reserveUpgrade,
  SubscriptionConflict,
  SubscriptionUnknown,
} from "synza/provider";
import type {
  ReplacementEvidence,
  StartTerms,
  StripeAuthenticationAction,
  UpgradeProvider,
  UpgradeRequest,
} from "synza/provider";

import { resolveInvoicePayment } from "#invoice/payment.ts";
import { paymentPreference } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";
import type { StripeFailure } from "#setup/error.ts";
import { id, validId } from "#setup/read.ts";

import {
  bindingFor,
  checkBinding,
  checkStartInvoice,
  confirmedIntent,
  detachedSchedule,
  instant,
  itemPeriod,
  observe,
  restrictAgreement,
  restriction,
  validateBinding,
} from "./agreement.ts";
import type { Binding, Observation } from "./agreement.ts";
import { matchesFinalPhase, ownedSchedule } from "./change.ts";
import { retrieveInvoice, retrieveSubscription } from "./discovery.ts";
import { dispatchMutation } from "./requests.ts";
import { singleItem } from "./schedule.ts";
import { invoiceState } from "./verification.ts";

// @lat: [[subscription#Pending payments and unknown outcomes]]
export function upgradeProvider(
  ctx: StripeContext,
): UpgradeProvider<StripeAuthenticationAction, StripeFailure> {
  return Effect.fnUntraced(function* (tx, request) {
    const binding = yield* bindingFor(tx, ctx, { currentAssignmentId: request.source.selectionId });
    if (
      !binding ||
      binding.source.customerId !== request.source.customerId ||
      binding.source.endedAt ||
      binding.row.replacementSubscriptionId !== (request.selectionId ?? null) ||
      (!request.selectionId && (binding.row.pendingMutation || binding.row.replacementInvoiceId))
    )
      return yield* new SubscriptionUnknown();
    return {
      execute: (notify: (id: string) => Effect.Effect<void>) =>
        execute(ctx, binding, request, notify),
    };
  });
}

const unknown = (cause: unknown) => new SubscriptionUnknown({ cause: Redacted.make(cause) });

const execute = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Binding,
  request: UpgradeRequest,
  notify: (id: string) => Effect.Effect<void>,
) {
  const { source, selectionId } = request;
  const sub = yield* retrieveSubscription(
    ctx.stripe,
    binding.subscriptionId,
    selectionId ? "payment" : "upgrade",
  ).pipe(Effect.mapError((error) => (selectionId ? unknown(error) : error)));
  const observation = yield* observe(ctx, binding, sub);
  if (selectionId) {
    const target = {
      ...request.target,
      selectionId,
      sourceAssignmentId: source.selectionId,
      customerId: source.customerId,
    };
    return yield* finish(ctx, observation, sub, { source, target }, notify);
  }
  const conflict = new SubscriptionConflict({ selectionId: source.selectionId });
  if (
    observation.status !== "active" ||
    !observation.period ||
    observation.cutoff !== null ||
    sub.pending_update !== null ||
    sub.pause_collection ||
    !matches(sub, binding, source)
  ) {
    yield* restrictAgreement(ctx, observation, notify);
    return yield* conflict;
  }
  const detached = yield* upgradeSchedule(ctx, binding, sub);
  // @lat: [[stripe#Payment route selection]]
  const method = sub.default_payment_method;
  if (
    sub.default_source ||
    (method &&
      (typeof method === "string" ||
        method.object !== "payment_method" ||
        method.type !== "card" ||
        id(method.customer) !== binding.customerRef ||
        !validId(method.id)))
  )
    return yield* new PaymentRequired({});
  if (!method) {
    const preference = yield* paymentPreference(ctx.stripe, binding.customerRef);
    if (!preference.card || preference.default_source !== null)
      return yield* new PaymentRequired({});
  }
  const reserved = yield* billingTransaction(ctx.db, (tx) =>
    Effect.gen(function* () {
      yield* checkBinding(tx, ctx, binding);
      const target = yield* reserveUpgrade(tx, ctx.tables, request);
      const changes = {
        ...(detached && { stripeSubscriptionScheduleId: null }),
        ...observation.period,
        replacementSubscriptionId: target.selectionId,
        observationRevision: binding.row.observationRevision + 1,
      };
      yield* tx.update(ctx.tables.synza_stripe_subscription, binding.row.id, changes);
      return { target, binding: { ...binding, row: { ...binding.row, ...changes } } };
    }),
  );
  const result = yield* dispatch(ctx.stripe, reserved.binding, reserved.target);
  if (!result) {
    yield* billingTransaction(ctx.db, (tx) =>
      Effect.gen(function* () {
        yield* checkBinding(tx, ctx, reserved.binding);
        yield* acceptUpgrade(tx, ctx.tables, {
          source,
          target: reserved.target,
          outcome: "closed",
          eligible: false,
          cutoff: undefined,
          cleared: false,
        });
        yield* tx.update(ctx.tables.synza_stripe_subscription, binding.row.id, {
          replacementSubscriptionId: null,
        });
      }),
    );
    return yield* conflict;
  }
  const current = yield* observe(ctx, reserved.binding, result).pipe(Effect.mapError(unknown));
  return yield* finish(ctx, current, result, { source, target: reserved.target }, notify, true);
});

// @lat: [[stripe#Verification by operation]]
function dispatch(stripe: Stripe, binding: Binding, target: StartTerms) {
  return dispatchMutation(
    stripe,
    `upgrade:${target.selectionId}`,
    (request) =>
      stripe.subscriptions.update(
        binding.subscriptionId,
        {
          items: [
            { id: binding.row.stripeSubscriptionItemId!, price: target.priceId, quantity: 1 },
          ],
          metadata: { synza_subscription_id: target.selectionId },
          billing_cycle_anchor: { type: "now" },
          proration_behavior: "always_invoice",
          payment_behavior: "pending_if_incomplete",
          expand: ["latest_invoice.payments"],
        },
        request,
      ),
    ["items[0][price]"],
  ).pipe(Effect.mapError(unknown));
}

type Upgrade = { source: StartTerms; target: StartTerms };

// @lat: [[stripe#Subscription operations]]
const upgradeSchedule = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Binding,
  sub: Stripe.Subscription,
  verified?: Effect.Success<ReturnType<typeof ownedSchedule>>,
) {
  if (detachedSchedule(binding, sub)) return true;
  if (!binding.row.stripeSubscriptionScheduleId && !sub.schedule) return false;
  const owned = verified ?? (yield* ownedSchedule(ctx, binding, sub));
  // A direct update can split the phase without moving the release boundary.
  if (!matchesFinalPhase(owned, null))
    return yield* new SubscriptionConflict({ selectionId: binding.source.id });
  return false;
});

const finish = Effect.fnUntraced(function* (
  ctx: StripeContext,
  observation: Observation,
  sub: Stripe.Subscription,
  terms: Upgrade,
  notify: (id: string) => Effect.Effect<void>,
  dispatched = false,
) {
  const evidence = yield* verifyUpgrade(ctx, observation, sub, terms, {
    command: true,
    dispatched,
  });
  const result = yield* billingTransaction(ctx.db, (tx) => recordUpgrade(tx, ctx, evidence));
  // @lat: [[webhook#When handlers run]]
  // Report acceptance once, before any fallible interaction read. Do not also return changed.
  if (result.changed) yield* notify(result.changed);
  if (result.outcome === "activated" || result.outcome === "alreadyActive")
    return { accepted: true, state: { status: "active" } } as const;
  if (evidence.failure) return yield* unknown(evidence.failure);
  if (result.outcome === "unknown") return yield* new SubscriptionUnknown();
  if (result.outcome === "closed") return { accepted: false, state: { status: "closed" } } as const;
  if (evidence.interaction) {
    const payment = yield* resolveInvoicePayment(
      ctx.stripe,
      evidence.interaction,
      observation.binding.customerRef,
    ).pipe(Effect.mapError(unknown));
    return { accepted: false, state: invoiceState(payment) };
  }
  return { accepted: false, state: { status: "pending" } } as const;
});

function matches(sub: Stripe.Subscription, binding: Binding, terms: StartTerms) {
  const itemId = binding.row.stripeSubscriptionItemId;
  return validId(itemId) && singleItem(sub, terms)?.id === itemId;
}

// @lat: [[stripe#Verification by operation]]
function resetAnchor({ row }: Binding, seconds: number | null) {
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
  binding: Binding,
  sub: Stripe.Subscription,
  { source, target }: Upgrade,
) {
  const update = sub.pending_update;
  const items = update?.subscription_items;
  const item = items?.[0];
  if (
    update?.metadata?.synza_subscription_id !== target.selectionId ||
    items?.length !== 1 ||
    item?.id !== binding.row.stripeSubscriptionItemId ||
    item?.price?.id !== target.priceId ||
    item.quantity !== 1 ||
    (item.subscription !== undefined && item.subscription !== sub.id) ||
    !matches(sub, binding, source)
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
  {
    command = false,
    dispatched = false,
    adjustment,
    lifecycle = false,
    owned,
  }: {
    command?: boolean;
    dispatched?: boolean;
    adjustment?: string | undefined;
    lifecycle?: boolean;
    owned?: Effect.Success<ReturnType<typeof ownedSchedule>> | undefined;
  },
) {
  const { binding, status } = observation;
  const { source, target } = terms;
  const period = observation.period ?? itemPeriod(sub.items?.data?.[0]);
  // Renewal advances the item period, not the upgrade's reset anchor.
  const anchor = resetAnchor(binding, sub.billing_cycle_anchor);
  const applied =
    sub.pending_update === null &&
    sub.metadata?.synza_subscription_id === target.selectionId &&
    matches(sub, binding, target) &&
    period &&
    anchor &&
    anchor <= period.currentPeriodStartAt &&
    (!dispatched || anchor.getTime() === period.currentPeriodStartAt.getTime());
  const pending = pendingUpgrade(binding, sub, terms);
  // A release delivery can already have accepted this update before its response arrives.
  // Keep inconclusive Schedule evidence on the ordinary replacement replay path.
  const schedule = yield* Effect.result(upgradeSchedule(ctx, binding, sub, owned));
  const current = schedule._tag === "Failure" ? restriction(observation) : observation;
  const application: ReplacementEvidence["application"] = applied
    ? "applied"
    : pending
      ? "pending"
      : sub.pending_update === null && matches(sub, binding, source)
        ? "absent"
        : "unknown";
  const facts: ReplacementEvidence = {
    source,
    target,
    application: schedule._tag === "Failure" ? "unknown" : application,
    payment: "unverified",
    eligibility:
      status === "active" ? "eligible" : status === "trialing" ? "trial" : observation.eligibility,
    cutoff: current.cutoff,
    cleared: !!confirmedIntent(current).clear,
    terminated: status === "canceled",
  };
  const base = {
    pendingAnchor: pending?.anchor,
    observation: current,
    detached: schedule._tag === "Success" && schedule.success,
    facts,
    invoiceId: undefined,
    interaction: undefined,
    failure: undefined,
  };
  if (schedule._tag === "Failure") return { ...base, failure: unknown(schedule.failure) };
  if (application === "unknown") return { ...base, failure: new SubscriptionUnknown() };
  // @lat: [[stripe#Verification by operation#Lifecycle changes]]
  // A matching pending update proves the source is still current. No payment read is needed.
  if (lifecycle && application === "pending") return base;
  const latest = sub.latest_invoice;
  // Only the immediate response proves application outside paused resumption without a payment read.
  if (
    application === "applied" &&
    dispatched &&
    status === "active" &&
    !sub.pause_collection &&
    (typeof latest !== "object" || !latest || latest.status === "paid")
  )
    return { ...base, facts: { ...facts, payment: "paid" } } as const;
  const result = yield* Effect.result(
    verifyAdjustment(ctx, binding, sub, target, adjustment, command),
  );
  if (result._tag === "Failure") return { ...base, failure: result.failure };
  const invoice = result.success;
  const payment =
    invoice.status === "paid" ? "paid" : invoice.status === "void" ? "void" : "outstanding";
  if (payment === "void" && application !== "absent")
    return { ...base, failure: new SubscriptionUnknown() };
  return {
    ...base,
    facts: { ...facts, payment },
    invoiceId: invoice.id,
    interaction: command && payment === "outstanding" ? invoice : undefined,
  } as const;
});

const verifyAdjustment = Effect.fnUntraced(function* (
  ctx: StripeContext,
  binding: Binding,
  sub: Stripe.Subscription,
  target: StartTerms,
  adjustment: string | undefined,
  command: boolean,
) {
  const retained = binding.row.replacementInvoiceId;
  const latest = sub.latest_invoice;
  const reference = retained ?? adjustment ?? id(latest);
  if (retained && adjustment && adjustment !== retained) return yield* new SubscriptionUnknown();
  const invoice =
    typeof latest === "object" && latest?.id === reference
      ? latest
      : reference && validId(reference)
        ? yield* retrieveInvoice(ctx.stripe, reference, !command)
        : undefined;
  const parent = invoice?.parent?.subscription_details;
  if (
    !invoice ||
    invoice.object !== "invoice" ||
    !validId(invoice.id) ||
    invoice.id !== reference ||
    invoice.id === binding.row.stripeInvoiceId ||
    invoice.billing_reason !== "subscription_update" ||
    id(invoice.customer) !== binding.customerRef ||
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
  if (
    invoice.status !== "paid" &&
    invoice.status !== "open" &&
    invoice.status !== "draft" &&
    invoice.status !== "void"
  )
    return yield* new SubscriptionUnknown();
  return invoice;
});

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const recordUpgrade = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ctx: StripeContext,
  evidence: Effect.Success<ReturnType<typeof verifyUpgrade>>,
  startInvoiceId?: string,
) {
  const { facts, observation, invoiceId } = evidence;
  const { binding, status, period, endedAt } = observation;
  const { row } = binding;
  const table = ctx.tables.synza_stripe_subscription;
  const intent = confirmedIntent(observation);
  // A webhook can already have accepted this target. Never write a stale observation on replay.
  const current = yield* bindingFor(tx, ctx, { stripeSubscriptionId: binding.subscriptionId });
  const result = yield* acceptReplacement(tx, ctx.tables, ctx.catalog, facts);
  if (result.outcome === "alreadyActive") {
    if (startInvoiceId && current?.row.stripeInvoiceId !== startInvoiceId)
      return yield* new SubscriptionUnknown();
    return result;
  }
  yield* validateBinding(binding, current);
  // @lat: [[stripe#Operation identity and correlation]]
  // The original Start and the adjustment cannot claim the same Invoice.
  if (startInvoiceId) {
    if (startInvoiceId === invoiceId) return yield* new SubscriptionUnknown();
    yield* checkStartInvoice(tx, ctx, row, startInvoiceId);
  }
  if (
    invoiceId &&
    !row.replacementInvoiceId &&
    (Option.isSome(yield* tx.one(table.where({ replacementInvoiceId: invoiceId }))) ||
      Option.isSome(yield* tx.one(table.where({ stripeInvoiceId: invoiceId }))))
  )
    return yield* new SubscriptionUnknown();
  const activated = result.outcome === "activated";
  const resolved = activated || result.outcome === "closed";
  const changes = {
    ...(startInvoiceId && { stripeInvoiceId: startInvoiceId }),
    ...(evidence.detached && { stripeSubscriptionScheduleId: null }),
    ...(activated && { currentAssignmentId: facts.target.selectionId }),
    replacementSubscriptionId: resolved ? null : row.replacementSubscriptionId,
    replacementInvoiceId: resolved ? null : (invoiceId ?? row.replacementInvoiceId),
    replacementAnchorAt: resolved ? null : (evidence.pendingAnchor ?? row.replacementAnchorAt),
    observationRevision: row.observationRevision + 1,
    status,
    ...((resolved || facts.application === "pending") && period),
    ...(endedAt && { endedAt }),
    ...(intent.clear && { pendingMutation: null }),
  };
  yield* tx.update(table, row.id, changes);
  return { ...result, binding: { ...binding, row: { ...row, ...changes } } };
});
