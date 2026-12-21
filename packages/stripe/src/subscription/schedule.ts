/* Preserve a supported Stripe phase and verify future intent separately from application. */
import { Clock, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { ReplacementTerms } from "synza/provider";

import type {
  app,
  SynzaStripeSubscription,
  SynzaSubscription,
} from "#jazz/bindings/jazz.generated.ts";
import type { StripeContext } from "#setup/context.ts";
import { id, validId } from "#setup/read.ts";

import { dispatch, unresolved } from "./requests.ts";
import { itemTerms, singleItem, verifyAppliedTerms } from "./verification.ts";

type Phase = Stripe.SubscriptionSchedule.Phase;
type Schedule = Stripe.SubscriptionSchedule;
export type ManagedSchedule = NonNullable<ReturnType<typeof currentPhase>>;

// @lat: [[stripe#Subscription operations]]
export const schedulePlan = Effect.fnUntraced(function* (
  { stripe: client, db, tables }: StripeContext,
  binding: SynzaStripeSubscription,
  source: Stripe.Subscription,
  item: Stripe.SubscriptionItem,
  selection: string,
  terms: ReplacementTerms,
) {
  const migration = yield* dispatch(
    client,
    source.id,
    { key: `migrate:${selection}`, first: true },
    (request) =>
      client.subscriptionSchedules.create(
        { from_subscription: source.id, expand: ["subscription"] },
        request,
      ),
  );
  if (!migration) return null;
  const current = expanded(migration, source);
  const phase = current && currentPhase(current, migration.id)?.phase;
  // A replay identifies the migration, not a Schedule we can safely rewrite.
  if (
    !current ||
    !phase ||
    migration.phases.length !== 1 ||
    migration.end_behavior !== "release" ||
    !scheduleSourceItem(current, item.id) ||
    current.status !== source.status ||
    current.currency !== source.currency ||
    phase.end_date !== item.current_period_end ||
    id(phase.items[0]!.price) !== item.price.id ||
    current.metadata?.synza_subscription_id !== source.metadata?.synza_subscription_id
  )
    return yield* unresolved(selection, "migration");
  // Reservation excludes competing commands. Termination can still close it during migration.
  const reserved = yield* db.one(
    tables.synza_stripe_subscription
      .where({
        id: binding.id,
        currentAssignmentId: binding.currentAssignmentId,
        stripeSubscriptionId: source.id,
        stripeCustomerMappingId: binding.stripeCustomerMappingId,
        replacementSubscriptionId: selection,
        pendingMutation: null,
        endedAt: null,
      })
      .select("id")
      .include({ replacement: tables.synza_subscription.select("phase") }),
  );
  if (
    Option.getOrUndefined(reserved)?.replacement?.phase !== "pending" ||
    phase.end_date * 1000 <= (yield* Clock.currentTimeMillis)
  )
    return yield* unresolved(selection, "superseded migration");
  const result = yield* dispatch(
    client,
    migration.id,
    { key: `configure:${selection}`, first: true },
    (request) =>
      client.subscriptionSchedules.update(
        migration.id,
        {
          end_behavior: "release",
          proration_behavior: "none",
          expand: ["subscription"],
          phases: [
            preserve(phase),
            {
              start_date: phase.end_date,
              duration: { interval: terms.interval, interval_count: terms.intervalCount },
              items: [{ price: terms.priceId, quantity: 1 }],
              metadata: { synza_subscription_id: selection },
              ...(!terms.sameCycle && { billing_cycle_anchor: "phase_start" }),
              proration_behavior: "none",
            },
          ],
        },
        request,
      ),
  );
  if (!result || result.id !== migration.id) return yield* unresolved(selection, "configuration");
  return { schedule: result.id, sub: expanded(result, source) };
});

// @lat: [[subscription#Cancel and move to Free]]
export const changeSchedule = Effect.fnUntraced(function* (
  client: Stripe,
  { sub, schedule: { id: schedule }, phase }: ManagedSchedule,
  key: string,
  terminate: boolean,
) {
  if (phase.end_date * 1000 <= (yield* Clock.currentTimeMillis))
    return yield* unresolved(schedule, "phase boundary");
  const result = yield* dispatch(client, schedule, { key, first: true }, (request) =>
    terminate
      ? client.subscriptionSchedules.update(
          schedule,
          {
            end_behavior: "cancel",
            phases: [preserve(phase)],
            proration_behavior: "none",
            expand: ["subscription"],
          },
          request,
        )
      : client.subscriptionSchedules.release(schedule, { preserve_cancel_date: false }, request),
  );
  if (
    !result ||
    result.id !== schedule ||
    result.object !== "subscription_schedule" ||
    id(result.customer) !== id(sub.customer)
  )
    return yield* unresolved(schedule, "Schedule response");
  if (terminate) return expanded(result, sub);
  if (result.status !== "released" || result.released_subscription !== sub.id)
    return yield* unresolved(schedule, "release");
});

function expanded(
  schedule: Stripe.Response<Schedule>,
  source: Stripe.Subscription,
): Stripe.Response<Stripe.Subscription> | undefined {
  const sub = schedule.subscription;
  if (
    !sub ||
    typeof sub === "string" ||
    sub.object !== "subscription" ||
    sub.id !== source.id ||
    id(sub.customer) !== id(source.customer) ||
    id(sub.schedule) !== schedule.id ||
    schedule.lastResponse.headers["idempotent-replayed"] === "true"
  )
    return;
  return { ...sub, schedule, lastResponse: schedule.lastResponse };
}

// @lat: [[subscription#Scheduled activation]]
export const scheduleDecision = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  binding: SynzaStripeSubscription,
  source: SynzaSubscription & { planVersion: { priceCurrency: string | null } | null },
  target: SynzaSubscription & { planVersion: { priceCurrency: string | null } | null },
  sub: Stripe.Subscription,
  owned: string | null,
  released: string | undefined,
  now: Date,
  history?: Schedule,
) {
  const boundary = target.boundaryAt && target.boundaryAt.getTime() / 1000;
  const item = singleItem(sub);
  if (
    !owned ||
    !boundary ||
    !item ||
    target.sourceAssignmentId !== source.id ||
    target.customerId !== source.customerId ||
    sub.pending_update ||
    (sub.schedule && id(sub.schedule) !== owned)
  )
    return yield* unresolved(target.id, "Schedule owner");
  const managed = currentPhase(sub, owned);
  const phase = managed?.phase;
  const terms = yield* itemTerms(sub, item, target.id);
  if (sub.metadata?.synza_subscription_id === target.id) {
    const prior = history?.phases?.at(-1);
    const rolled =
      history?.id === owned &&
      history.object === "subscription_schedule" &&
      id(history.customer) === id(sub.customer) &&
      prior?.start_date === boundary &&
      prior.end_date > boundary &&
      ((history.status === "completed" &&
        history.end_behavior === "release" &&
        id(history.subscription) === sub.id &&
        history.completed_at &&
        history.completed_at >= prior.end_date) ||
        (history.status === "released" &&
          history.released_subscription === sub.id &&
          history.released_at &&
          history.released_at > boundary)) &&
      prior.metadata?.synza_subscription_id === target.id &&
      supportedPhase(prior) &&
      prior.trial_end == null &&
      id(prior.items[0]!.price) === terms.priceId &&
      item.current_period_start >= prior.end_date;
    if (
      sub.status === "trialing" ||
      (sub.trial_end != null && sub.trial_end > boundary) ||
      (target.phase !== "scheduled" && !(target.phase === "pending" && phase)) ||
      boundary * 1000 > now.getTime() ||
      (item.current_period_start !== boundary && !rolled) ||
      !(item.current_period_end > item.current_period_start) ||
      (sub.schedule &&
        (!phase ||
          phase.trial_end != null ||
          phase.start_date !== boundary ||
          phase.metadata?.synza_subscription_id !== target.id))
    )
      return yield* unresolved(target.id, "applied phase");
    yield* verifyAppliedTerms(tx, tables, target, terms);
    if (sub.status !== "active" || sub.pause_collection) return { decision: "waiting" } as const;
    return { decision: "applied", item } as const;
  }
  if (item.id !== binding.stripeSubscriptionItemId)
    return yield* unresolved(target.id, "source item");
  const mappings = yield* verifyAppliedTerms(tx, tables, source, terms);
  if (
    !sub.schedule &&
    released === owned &&
    target.phase === "scheduled" &&
    !sub.cancel_at &&
    !sub.cancel_at_period_end
  )
    return { decision: "closed" } as const;
  if (!managed || !phase || phase.end_date !== boundary)
    return yield* unresolved(target.id, "source phase");
  const { schedule } = managed;
  const next = schedule.phases.at(-1);
  if (
    next === phase &&
    schedule.end_behavior === "cancel" &&
    sub.cancel_at === boundary &&
    target.phase === "scheduled"
  )
    return { decision: "closed" } as const;
  const price = next && id(next.items?.[0]?.price ?? null);
  if (
    !next ||
    !price ||
    schedule.phases.length !== 2 ||
    schedule.phases[0] !== phase ||
    next.start_date !== boundary ||
    next.end_date <= boundary ||
    boundary * 1000 <= now.getTime() ||
    next.metadata?.synza_subscription_id !== target.id ||
    !supportedPhase(next) ||
    next.trial_end != null ||
    next.proration_behavior !== "none" ||
    schedule.end_behavior !== "release" ||
    sub.cancel_at ||
    sub.cancel_at_period_end ||
    ((target.billingInterval !== source.billingInterval ||
      target.billingIntervalCount !== source.billingIntervalCount) &&
      next.billing_cycle_anchor !== "phase_start")
  )
    return yield* unresolved(target.id, "future phase");
  yield* verifyAppliedTerms(
    tx,
    tables,
    target,
    { currency: sub.currency, priceId: price },
    mappings,
  );
  return { decision: "scheduled" } as const;
});

export function scheduleSourceItem(
  sub: Stripe.Subscription,
  itemId: string,
  withdrawingEnd = false,
) {
  const item = singleItem(sub);
  if (
    item?.id === itemId &&
    item.quantity === 1 &&
    validId(item.price?.id) &&
    (sub.status === "active" ||
      sub.status === "past_due" ||
      (sub.status === "trialing" && sub.trial_end === item.current_period_end)) &&
    sub.collection_method === "charge_automatically" &&
    !sub.pause_collection &&
    !sub.pending_update &&
    (withdrawingEnd || (sub.cancel_at === null && sub.cancel_at_period_end === false)) &&
    !sub.discounts?.length &&
    !sub.default_tax_rates?.length &&
    !sub.automatic_tax?.enabled &&
    !sub.description &&
    !sub.invoice_settings?.custom_fields?.length &&
    !sub.invoice_settings?.footer &&
    !sub.invoice_settings?.description &&
    !sub.billing_thresholds &&
    !item.discounts?.length &&
    !item.tax_rates?.length &&
    !item.billing_thresholds &&
    !Object.keys(item.metadata ?? {}).length
  )
    return item;
}

export function currentPhase(sub: Stripe.Subscription, owned: string | null) {
  const s = sub.schedule;
  if (
    !owned ||
    !s ||
    typeof s === "string" ||
    s.object !== "subscription_schedule" ||
    s.id !== owned ||
    s.status !== "active" ||
    id(s.customer) !== id(sub.customer) ||
    id(s.subscription) !== sub.id ||
    s.pause_schedules?.length ||
    !s.current_phase ||
    !Array.isArray(s.phases)
  )
    return;
  const phase = s.phases.find((p) => p.start_date === s.current_phase?.start_date);
  const item = sub.items?.data?.[0];
  if (
    !phase ||
    !item ||
    !supportedPhase(phase) ||
    phase.end_date !== s.current_phase.end_date ||
    phase.end_date !== item.current_period_end ||
    phase.start_date >= phase.end_date ||
    id(phase.items[0]!.price) !== item.price?.id
  )
    return;
  return { phase, schedule: s, item, sub };
}

function supportedPhase(p: Phase) {
  const i = p.items?.[0];
  return (
    i &&
    p.items.length === 1 &&
    i.quantity === 1 &&
    !i.discounts?.length &&
    !i.tax_rates?.length &&
    !i.billing_thresholds &&
    !Object.keys(i.metadata ?? {}).length &&
    !p.add_invoice_items?.length &&
    !p.application_fee_percent &&
    !p.automatic_tax?.enabled &&
    !p.billing_thresholds &&
    !p.default_tax_rates?.length &&
    !p.description &&
    !p.discounts?.length &&
    !p.on_behalf_of &&
    !p.transfer_data &&
    !p.invoice_settings?.custom_fields?.length &&
    !p.invoice_settings?.footer &&
    !p.invoice_settings?.description &&
    !p.invoice_settings?.days_until_due &&
    (!p.collection_method || p.collection_method === "charge_automatically")
  );
}

function preserve(p: Phase): Stripe.SubscriptionScheduleUpdateParams.Phase {
  return {
    start_date: p.start_date,
    end_date: p.end_date,
    items: [{ price: id(p.items[0]!.price)!, quantity: 1 }],
    ...(p.metadata && { metadata: p.metadata }),
    ...(p.default_payment_method && { default_payment_method: id(p.default_payment_method)! }),
    ...(p.trial_end && { trial_end: p.trial_end }),
    ...(p.billing_cycle_anchor && { billing_cycle_anchor: p.billing_cycle_anchor }),
    ...(p.collection_method && { collection_method: p.collection_method }),
    proration_behavior: p.proration_behavior,
  };
}
