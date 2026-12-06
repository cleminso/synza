import { DateTime, Effect, Option } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import { resolveStripeTaxTreatment, type PriceTerms } from "#catalog/terms.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { completeEmbeddedListEffect, instant, resourceId } from "#provider/resources.ts";
import { operationMetadataKey, versionMetadataKey } from "#subscriptions/purchase.ts";
import type { AppliedTerms } from "#subscriptions/purchase.ts";

const unknownOutcome = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish qualifying subscription activation evidence.",
  });

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw unknownOutcome();
}

// @lat: [[stripe#Subscription operations]]
// Schedule phases use UTC calendar intervals, including short-month clamping.
export function scheduledPeriodEnd(boundary: number, interval: "month" | "year") {
  const start = DateTime.make(boundary * 1000);
  if (Option.isNone(start)) return undefined;
  return (
    DateTime.toEpochMillis(
      DateTime.add(start.value, interval === "month" ? { months: 1 } : { years: 1 }),
    ) / 1000
  );
}

export function matchesScheduledTargetPhase(
  phase: Stripe.SubscriptionSchedule.Phase | undefined,
  boundary: number,
  endsAt: number,
  priceId: string,
): phase is Stripe.SubscriptionSchedule.Phase {
  return (
    phase !== undefined &&
    phase.start_date === boundary &&
    phase.end_date === endsAt &&
    phase.items.length === 1 &&
    resourceId(phase.items[0]?.price) === priceId &&
    phase.items[0]?.quantity === 1
  );
}

export const readSubscriptionObservation = Effect.fnUntraced(function* (
  stripe: Stripe,
  subscriptionId: string,
): Effect.fn.Return<
  { subscription: Stripe.Subscription; items: Stripe.SubscriptionItem[] },
  SynzaError
> {
  const subscription = yield* Effect.tryPromise({
    try: () => stripe.subscriptions.retrieve(subscriptionId, {}, stripeRequestOptions),
    catch: unknownOutcome,
  });
  return { subscription, items: yield* readSubscriptionItems(stripe, subscription) };
});

// Complete the supplied observation without retrieving its Subscription again.
export const readSubscriptionItems = (stripe: Stripe, subscription: Stripe.Subscription) =>
  completeEmbeddedListEffect(
    subscription.items,
    (item) =>
      item.subscription !== undefined &&
      item.quantity !== undefined &&
      item.price != null &&
      item.price.id !== undefined &&
      item.price.livemode !== undefined &&
      item.price.tax_behavior !== undefined &&
      item.current_period_start !== undefined &&
      item.current_period_end !== undefined,
    (startingAfter) =>
      stripe.subscriptionItems.list(
        {
          subscription: subscription.id,
          limit: 100,
          ...(startingAfter === undefined ? {} : { starting_after: startingAfter }),
        },
        stripeRequestOptions,
      ),
  );
// Publication permits unspecified Prices only through the account default.
// Resolve once in acquisition; pure predicates must not hide a settings GET.
export const readPriceTaxTreatment = Effect.fnUntraced(function* (
  stripe: Stripe,
  price: Stripe.Price,
  currency: PriceTerms["currency"],
): Effect.fn.Return<PriceTerms["taxTreatment"], SynzaError> {
  const explicit = yield* Effect.try({
    try: () => {
      requireEvidence(
        price.tax_behavior === "inclusive" ||
          price.tax_behavior === "exclusive" ||
          price.tax_behavior === "unspecified" ||
          price.tax_behavior === null,
      );
      return price.tax_behavior === "inclusive"
        ? ("inclusive" as const)
        : price.tax_behavior === "exclusive"
          ? ("exclusive" as const)
          : undefined;
    },
    catch: unknownOutcome,
  });
  return yield* resolveStripeTaxTreatment(stripe, currency, explicit).pipe(
    Effect.mapError(unknownOutcome),
    Effect.catchDefect(() => Effect.fail(unknownOutcome())),
  );
});

// @lat: [[stripe#Catalog publication]]
// Caller must supply the exact-version mapping with mappingVerifiedAt, Product/Price
// IDs, and verified account/mode scope. Publication already proves immutable terms.
// Callers check current Price mode; tax evidence must use current behavior/defaults.
export function verifyPrice(
  price: Stripe.Price,
  priceId: string,
  terms: PriceTerms,
  taxTreatment: PriceTerms["taxTreatment"],
): void {
  requireEvidence(
    price.tax_behavior === "inclusive" ||
      price.tax_behavior === "exclusive" ||
      price.tax_behavior === "unspecified" ||
      price.tax_behavior === null,
  );
  requireEvidence(
    price.id === priceId &&
      taxTreatment === terms.taxTreatment &&
      ((price.tax_behavior !== "inclusive" && price.tax_behavior !== "exclusive") ||
        price.tax_behavior === taxTreatment),
  );
}

export function appliedItem(
  subscription: Stripe.Subscription,
  items: readonly Stripe.SubscriptionItem[],
  priceId: string,
  terms: PriceTerms,
  taxTreatment: PriceTerms["taxTreatment"],
): Stripe.SubscriptionItem | undefined {
  requireEvidence(
    subscription.pending_update !== undefined &&
      subscription.trial_start !== undefined &&
      subscription.trial_end !== undefined &&
      subscription.pause_collection !== undefined,
  );
  if (
    subscription.status !== "active" ||
    subscription.pending_update !== null ||
    subscription.trial_start !== null ||
    subscription.trial_end !== null ||
    subscription.pause_collection !== null
  )
    return undefined;
  return readCurrentSubscriptionItem(subscription, items, priceId, terms, taxTreatment);
}

// @lat: [[stripe#Payment coverage evidence]]
// Current item terms are separate from target activation. An unpaid pending
// update can leave the accepted source item applied while its renewal settles.
export function readCurrentSubscriptionItem(
  subscription: Stripe.Subscription,
  items: readonly Stripe.SubscriptionItem[],
  priceId: string,
  terms: PriceTerms,
  taxTreatment: PriceTerms["taxTreatment"],
): Stripe.SubscriptionItem {
  requireEvidence(items.length === 1);
  const item = items[0]!;
  requireEvidence(
    typeof item.id === "string" &&
      item.id.length > 0 &&
      item.subscription === subscription.id &&
      item.quantity === 1,
  );
  verifyPrice(item.price, priceId, terms, taxTreatment);
  requireEvidence(item.price.livemode === subscription.livemode);
  instant(item.current_period_start);
  instant(item.current_period_end);
  requireEvidence(item.current_period_start < item.current_period_end);
  return item;
}

// @lat: [[stripe#Payment coverage evidence]]
// Pending updates can settle before their terms apply. These facts intentionally
// contain no invoice settlement or local assignment acceptance.
export function verifyAppliedSubscriptionTerms(options: {
  readonly subscription: Stripe.Subscription;
  readonly items: readonly Stripe.SubscriptionItem[];
  readonly taxTreatment: PriceTerms["taxTreatment"];
  readonly subscriptionId: string;
  readonly subscriptionItemId: string;
  readonly stripeCustomerId: string;
  readonly livemode: boolean;
  readonly operationId: string;
  readonly planVersionId: string;
  readonly priceId: string;
  readonly terms: PriceTerms;
  readonly billingCycleAnchor: number;
  /** Native schedule acceptance already binds this owned Subscription and target. */
  readonly boundSchedule?: { readonly scheduleId: string } | undefined;
  readonly now: Date;
}):
  | {
      readonly appliedTerms: AppliedTerms;
      readonly periodStartsAt: string;
      readonly periodEndsAt: string;
      readonly cancelAtPeriodEnd: boolean;
      readonly subscriptionScheduleId: string | null;
      readonly status: "active";
    }
  | undefined {
  requireEvidence(
    Number.isFinite(options.now.getTime()) &&
      options.terms.amountMinor > 0n &&
      options.subscriptionId.length > 0 &&
      options.subscriptionItemId.length > 0 &&
      options.operationId.length > 0 &&
      options.planVersionId.length > 0 &&
      typeof options.livemode === "boolean",
  );
  instant(options.billingCycleAnchor);
  const { subscription } = options;
  requireEvidence(
    subscription.id === options.subscriptionId &&
      resourceId(subscription.customer) === options.stripeCustomerId &&
      subscription.currency === options.terms.currency &&
      subscription.livemode === options.livemode &&
      (options.boundSchedule
        ? options.boundSchedule.scheduleId.length > 0 &&
          (subscription.schedule === null ||
            resourceId(subscription.schedule) === options.boundSchedule.scheduleId)
        : subscription.metadata?.[operationMetadataKey] === options.operationId &&
          subscription.metadata[versionMetadataKey] === options.planVersionId),
  );
  const item = appliedItem(
    subscription,
    options.items,
    options.priceId,
    options.terms,
    options.taxTreatment,
  );
  if (!item) return undefined;
  requireEvidence(
    item.id === options.subscriptionItemId &&
      subscription.billing_cycle_anchor === options.billingCycleAnchor &&
      typeof subscription.cancel_at_period_end === "boolean",
  );
  return {
    appliedTerms: { subscriptionItemId: item.id, priceId: options.priceId },
    periodStartsAt: instant(item.current_period_start),
    periodEndsAt: instant(item.current_period_end),
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    subscriptionScheduleId: resourceId(subscription.schedule) ?? null,
    status: "active",
  };
}
