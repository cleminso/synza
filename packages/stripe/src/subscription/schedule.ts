/* Inspect Stripe Schedule terms and construct replacements for the remaining phases. */
import type Stripe from "stripe";

import type { RecurringPrice } from "synza/provider";

import { id, validId, validPage } from "#setup/read.ts";

type Phase = Stripe.SubscriptionSchedule.Phase;
type ItemPrice = Pick<RecurringPrice, "providerPriceId" | "currency">;
type PhasePrice = Pick<
  RecurringPrice,
  "interval" | "intervalCount" | "currency" | "providerPriceId"
>;
type PhaseTarget = { readonly row: { readonly id: string }; readonly price: PhasePrice };

export function singleItem(
  sub: Stripe.Subscription,
  terms?: ItemPrice,
): Stripe.SubscriptionItem | undefined {
  const items = sub.items;
  if (
    sub.collection_method !== "charge_automatically" ||
    !validPage(items) ||
    items.has_more ||
    items.data.length !== 1
  )
    return;
  const item = items.data[0];
  if (
    item?.quantity === 1 &&
    validId(item.price?.id) &&
    (!terms || matchesTerms(sub, item, terms)) &&
    (item.price.currency === undefined || item.price.currency === sub.currency) &&
    (item.subscription === undefined || item.subscription === sub.id)
  )
    return item;
}

export function matchesTerms(
  sub: Stripe.Subscription,
  item: Stripe.SubscriptionItem,
  terms: ItemPrice,
) {
  return sub.currency === terms.currency && item.price.id === terms.providerPriceId;
}

// @lat: [[stripe#Subscription operations]]
export function supportsAttachment(sub: Stripe.Subscription, source?: ItemPrice): boolean {
  const item = singleItem(sub, source);
  return (
    !!item &&
    supportsItem(item) &&
    supportsSettings(sub) &&
    !sub.discounts?.length &&
    !sub.default_tax_rates?.length &&
    !sub.billing_schedules?.length &&
    !sub.billing_cycle_anchor_config &&
    sub.days_until_due == null &&
    !sub.pause_collection &&
    !sub.pending_invoice_item_interval &&
    !sub.managed_payments?.enabled
  );
}

export function matchesScheduleOwner(
  schedule: Stripe.SubscriptionSchedule,
  sub: Stripe.Subscription,
) {
  return (
    validId(schedule.id) &&
    id(sub.schedule) === schedule.id &&
    validId(sub.id) &&
    id(schedule.subscription) === sub.id &&
    validId(id(sub.customer)) &&
    id(schedule.customer) === id(sub.customer)
  );
}

export function inspectSchedule(schedule: Stripe.SubscriptionSchedule, sub: Stripe.Subscription) {
  if (!matchesScheduleOwner(schedule, sub) || !supportsAttachment(sub)) return;
  const active = schedule.current_phase;
  const phases = schedule.phases;
  const defaults = schedule.default_settings;
  if (
    schedule.status !== "active" ||
    !active ||
    !Array.isArray(phases) ||
    schedule.pause_schedules?.length ||
    (schedule.end_behavior !== "release" && schedule.end_behavior !== "cancel") ||
    (defaults && !supportsSettings(defaults)) ||
    (defaults?.billing_cycle_anchor != null && defaults.billing_cycle_anchor !== "automatic")
  )
    return;
  const index = phases.findIndex((phase) => phase?.start_date === active.start_date);
  if (index < 0 || phases.length > index + 2) return;
  const current = phases[index];
  if (
    current.end_date !== active.end_date ||
    !supportsPhase(current) ||
    current.currency !== sub.currency ||
    id(current.items[0].price) !== sub.items.data[0].price.id ||
    (sub.status === "trialing"
      ? current.trial_end !== current.end_date || current.trial_end !== sub.trial_end
      : current.trial_end != null && current.trial_end !== sub.trial_end) ||
    phases.slice(0, index).some((past) => !(past?.end_date <= current.start_date))
  )
    return;
  const future = phases.length > index + 1 ? phases[index + 1] : undefined;
  if (
    phases.length > index + 1 &&
    (future?.start_date !== current.end_date ||
      future.trial_end != null ||
      future.default_payment_method != null ||
      future.currency !== current.currency ||
      !supportsPhase(future))
  )
    return;
  return { id: schedule.id, endBehavior: schedule.end_behavior, current, future } as const;
}

type InspectedSchedule = NonNullable<ReturnType<typeof inspectSchedule>>;

function supportsSettings(
  settings: Stripe.Subscription | Stripe.SubscriptionSchedule.DefaultSettings | Phase,
) {
  const invoice = settings.invoice_settings;
  return (
    (settings.collection_method == null || settings.collection_method === "charge_automatically") &&
    settings.application_fee_percent == null &&
    !settings.automatic_tax?.enabled &&
    !settings.automatic_tax?.liability &&
    !settings.automatic_tax?.disabled_reason &&
    !settings.billing_thresholds &&
    settings.description == null &&
    !settings.on_behalf_of &&
    !settings.transfer_data &&
    !invoice?.account_tax_ids?.length &&
    !invoice?.custom_fields?.length &&
    invoice?.description == null &&
    invoice?.footer == null &&
    (!invoice?.issuer || invoice.issuer.type === "self") &&
    (!invoice || !("days_until_due" in invoice) || invoice.days_until_due == null)
  );
}

function supportsItem(item: Stripe.SubscriptionItem | Stripe.SubscriptionSchedule.Phase.Item) {
  return !item.billing_thresholds && !item.discounts?.length && !item.tax_rates?.length;
}

export function validPhase(phase: Phase) {
  return (
    Number.isSafeInteger(phase?.start_date) &&
    Number.isSafeInteger(phase.end_date) &&
    phase.end_date > phase.start_date &&
    Array.isArray(phase.items) &&
    phase.items.length > 0 &&
    phase.items.every((item) => validId(id(item?.price)))
  );
}

function supportsPhase(phase: Phase) {
  const item = phase.items?.[0];
  return (
    validPhase(phase) &&
    supportsSettings(phase) &&
    !phase.add_invoice_items?.length &&
    !phase.default_tax_rates?.length &&
    !phase.discounts?.length &&
    !phase.trial &&
    (phase.billing_cycle_anchor == null ||
      phase.billing_cycle_anchor === "automatic" ||
      phase.billing_cycle_anchor === "phase_start") &&
    (phase.proration_behavior === "none" || phase.proration_behavior === "create_prorations") &&
    phase.items?.length === 1 &&
    item?.quantity === 1 &&
    (typeof item.price === "string" ||
      (!item.price.deleted && item.price.currency === phase.currency)) &&
    supportsItem(item)
  );
}

// @lat: [[stripe#Subscription operations]]
export function scheduleUpdate(
  current: Phase,
  change: PhaseTarget | "cancel" | "resume",
): Stripe.SubscriptionScheduleUpdateParams {
  const boundary = current.end_date;
  const item = current.items[0];
  const phases: Stripe.SubscriptionScheduleUpdateParams.Phase[] = [
    {
      start_date: current.start_date,
      end_date: boundary,
      currency: current.currency,
      items: [{ price: id(item.price)!, quantity: 1, metadata: item.metadata ?? undefined }],
      metadata: current.metadata ?? undefined,
      billing_cycle_anchor: current.billing_cycle_anchor ?? undefined,
      collection_method: current.collection_method ?? undefined,
      default_payment_method: id(current.default_payment_method) ?? undefined,
      automatic_tax: current.automatic_tax && { enabled: current.automatic_tax.enabled },
      trial_end: current.trial_end ?? undefined,
      proration_behavior: current.proration_behavior,
    },
  ];
  if (typeof change !== "string") {
    const { price, row } = change;
    phases.push({
      start_date: boundary,
      duration: { interval: price.interval, interval_count: price.intervalCount },
      currency: price.currency,
      items: [{ price: price.providerPriceId, quantity: 1 }],
      billing_cycle_anchor: "phase_start",
      proration_behavior: "none",
      metadata: { synza_subscription_id: row.id },
    });
  }
  return {
    end_behavior: change === "cancel" ? "cancel" : "release",
    proration_behavior: "none",
    phases,
  };
}

// @lat: [[stripe#Subscription operations]]
export function matchesFinalPhase(
  { endBehavior, current, future }: InspectedSchedule,
  cutoff: Date | null,
) {
  return (
    !future &&
    (cutoff
      ? endBehavior === "cancel" && cutoff.getTime() === current.end_date * 1000
      : endBehavior === "release")
  );
}

// @lat: [[stripe#Subscription operations]]
export function matchesFuture(
  { endBehavior, current, future }: InspectedSchedule,
  target: PhaseTarget,
  boundary: number,
): boolean {
  if (!future || current.end_date !== boundary) return false;
  const price = future.items[0].price;
  const { price: expected, row } = target;
  return (
    endBehavior === "release" &&
    future.currency === expected.currency &&
    future.metadata?.synza_subscription_id === row.id &&
    future.billing_cycle_anchor === "phase_start" &&
    future.proration_behavior === "none" &&
    id(price) === expected.providerPriceId &&
    (typeof price === "string" ||
      (!price.deleted &&
        price.recurring?.interval === expected.interval &&
        price.recurring.interval_count === expected.intervalCount)) &&
    future.end_date === cycleEnd(boundary, expected)
  );
}

function cycleEnd(boundary: number, target: PhasePrice) {
  const end = new Date(boundary * 1000);
  const day = end.getUTCDate();
  const months = target.intervalCount * (target.interval === "year" ? 12 : 1);
  // Clamp the anchor day to the last day of a shorter target month.
  end.setUTCMonth(end.getUTCMonth() + months + 1, 0);
  end.setUTCDate(Math.min(day, end.getUTCDate()));
  return end.getTime() / 1000;
}
