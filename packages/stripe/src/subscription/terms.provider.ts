import { Effect } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import { resolveStripeTaxTreatment, type PriceTerms } from "#catalog/stripePriceTerms.provider.ts";
import { operationMetadataKey, versionMetadataKey } from "#checkout/purchase.storage.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { amount, completeListEffect, instant, resourceId } from "#internal/stripeResource.ts";

import type { AppliedTerms } from "./subscriptionFacts.ts";

const unknownOutcome = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish qualifying subscription activation evidence.",
  });

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw unknownOutcome();
}

export const verifyPrice = Effect.fnUntraced(function* (
  stripe: Stripe,
  price: Stripe.Price,
  priceId: string,
  terms: PriceTerms,
): Effect.fn.Return<void, SynzaError> {
  const explicitTaxTreatment = yield* Effect.try({
    try: () => {
      requireEvidence(
        price.tax_behavior === "inclusive" ||
          price.tax_behavior === "exclusive" ||
          price.tax_behavior === "unspecified" ||
          price.tax_behavior === null,
      );
      requireEvidence(
        price.id === priceId &&
          resourceId(price.product) === terms.productId &&
          !(typeof price.product === "object" && price.product.deleted === true) &&
          price.currency === terms.currency &&
          price.type === "recurring" &&
          price.billing_scheme === "per_unit" &&
          price.custom_unit_amount === null &&
          price.transform_quantity === null &&
          price.recurring?.interval === terms.interval &&
          price.recurring.interval_count === 1 &&
          price.recurring.usage_type === "licensed" &&
          price.recurring.meter == null &&
          price.recurring.trial_period_days == null &&
          amount(price.unit_amount) === terms.amountMinor &&
          (price.unit_amount_decimal == null ||
            price.unit_amount_decimal.toString().replace(/\.0+$/, "") ===
              terms.amountMinor.toString()),
      );
      return price.tax_behavior === "inclusive"
        ? ("inclusive" as const)
        : price.tax_behavior === "exclusive"
          ? ("exclusive" as const)
          : undefined;
    },
    catch: unknownOutcome,
  });
  // Publication permits unspecified Prices only through the account default.
  // Resolve the same effective treatment; this does not enable tax collection.
  const treatment = yield* resolveStripeTaxTreatment(
    stripe,
    terms.currency,
    explicitTaxTreatment,
  ).pipe(
    Effect.mapError(unknownOutcome),
    // The shared resolver maps SDK settings. Malformed settings must remain
    // unknown evidence, as they were at the previous Promise boundary.
    Effect.catchDefect(() => Effect.fail(unknownOutcome())),
  );
  yield* Effect.try({
    try: () => requireEvidence(treatment === terms.taxTreatment),
    catch: unknownOutcome,
  });
});

export const appliedItem = Effect.fnUntraced(function* (
  stripe: Stripe,
  subscription: Stripe.Subscription,
  priceId: string,
  terms: PriceTerms,
): Effect.fn.Return<Stripe.SubscriptionItem | undefined, SynzaError> {
  const applicable = yield* Effect.try({
    try: () => {
      requireEvidence(
        subscription.pending_update !== undefined &&
          subscription.trial_start !== undefined &&
          subscription.trial_end !== undefined &&
          subscription.pause_collection !== undefined,
      );
      return (
        subscription.status === "active" &&
        subscription.pending_update === null &&
        subscription.trial_start === null &&
        subscription.trial_end === null &&
        subscription.pause_collection === null
      );
    },
    catch: unknownOutcome,
  });
  if (!applicable) return undefined;
  return yield* readCurrentSubscriptionItem(stripe, subscription, priceId, terms);
});

// @lat: [[stripe#Payment coverage evidence]]
// Current item terms are separate from target activation. An unpaid pending
// update can leave the accepted source item applied while its renewal settles.
export const readCurrentSubscriptionItem = Effect.fnUntraced(function* (
  stripe: Stripe,
  subscription: Stripe.Subscription,
  priceId: string,
  terms: PriceTerms,
): Effect.fn.Return<Stripe.SubscriptionItem, SynzaError> {
  const items = yield* completeListEffect(() =>
    stripe.subscriptionItems.list(
      { subscription: subscription.id, limit: 100 },
      stripeRequestOptions,
    ),
  );
  const item = yield* Effect.try({
    try: () => {
      requireEvidence(items.length === 1);
      const item = items[0]!;
      requireEvidence(item.subscription === subscription.id && item.quantity === 1);
      return item;
    },
    catch: unknownOutcome,
  });
  yield* verifyPrice(stripe, item.price, priceId, terms);
  return yield* Effect.try({
    try: () => {
      requireEvidence(item.price.livemode === subscription.livemode);
      instant(item.current_period_start);
      instant(item.current_period_end);
      requireEvidence(item.current_period_start < item.current_period_end);
      return item;
    },
    catch: unknownOutcome,
  });
});

// @lat: [[stripe#Payment coverage evidence]]
// Pending updates can settle before their terms apply. These facts intentionally
// contain no invoice settlement or local assignment acceptance.
export const verifyAppliedSubscriptionTerms = Effect.fnUntraced(function* (options: {
  readonly stripe: Stripe;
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
}): Effect.fn.Return<
  | {
      readonly appliedTerms: AppliedTerms;
      readonly periodStartsAt: string;
      readonly periodEndsAt: string;
      readonly cancelAtPeriodEnd: boolean;
      readonly subscriptionScheduleId: string | null;
      readonly status: "active";
    }
  | undefined,
  SynzaError
> {
  yield* Effect.try({
    try: () => {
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
    },
    catch: unknownOutcome,
  });
  const subscription = yield* Effect.tryPromise({
    try: () =>
      options.stripe.subscriptions.retrieve(options.subscriptionId, {}, stripeRequestOptions),
    catch: unknownOutcome,
  });
  yield* Effect.try({
    try: () =>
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
      ),
    catch: unknownOutcome,
  });
  const item = yield* appliedItem(options.stripe, subscription, options.priceId, options.terms);
  if (!item) return undefined;
  return yield* Effect.try({
    try: () => {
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
        status: "active" as const,
      };
    },
    catch: unknownOutcome,
  });
});
