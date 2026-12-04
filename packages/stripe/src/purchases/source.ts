import type Stripe from "stripe";

import { resourceId } from "#provider/resources.ts";

import { paidTransitionError } from "./requests.ts";

function requireSource(condition: unknown, message: string): asserts condition {
  if (!condition) throw paidTransitionError(message);
}

// @lat: [[stripeExecution#Subscription change coordination]]
// Capture only before the first update. Reentry reads the retained encoding.
export function captureScheduleSourcePhase(
  schedule: Stripe.SubscriptionSchedule,
  context: {
    readonly boundary?: number | undefined;
    readonly livemode: boolean;
    readonly stripeCustomerId: string;
    readonly sourceSubscriptionId: string;
    readonly sourcePriceId: string;
  },
): Stripe.SubscriptionScheduleUpdateParams.Phase {
  requireSource(context.boundary !== undefined, "The source schedule boundary is missing.");
  const phase = schedule.phases.find(
    (candidate) => candidate.start_date === schedule.current_phase?.start_date,
  );
  requireSource(
    schedule.status === "active" &&
      schedule.livemode === context.livemode &&
      resourceId(schedule.customer) === context.stripeCustomerId &&
      resourceId(schedule.subscription) === context.sourceSubscriptionId &&
      phase &&
      phase.start_date < context.boundary &&
      phase.end_date === context.boundary &&
      phase.items.length === 1 &&
      resourceId(phase.items[0]?.price) === context.sourcePriceId &&
      phase.items[0]?.quantity === 1,
    "The schedule source phase does not match the original billing boundary.",
  );
  requireSource(
    phase.add_invoice_items.length === 0 &&
      phase.application_fee_percent === null &&
      phase.billing_thresholds === null &&
      phase.invoice_settings === null &&
      phase.on_behalf_of === null &&
      phase.transfer_data === null &&
      phase.trial_end === null &&
      phase.trial !== true &&
      phase.items[0].billing_thresholds === null,
    "This schedule phase has settings that require explicit reconciliation.",
  );
  const item = phase.items[0];
  const preserveDiscount = (discount: Stripe.SubscriptionSchedule.Phase.Discount) => {
    const id = resourceId(discount.discount);
    if (id) return { discount: id };
    const promotionCode = resourceId(discount.promotion_code);
    if (promotionCode) return { promotion_code: promotionCode };
    const coupon = resourceId(discount.coupon);
    requireSource(coupon, "A current phase discount cannot be preserved.");
    return { coupon };
  };
  return {
    start_date: phase.start_date,
    end_date: context.boundary,
    items: [
      {
        price: context.sourcePriceId,
        quantity: 1,
        metadata: item.metadata ?? {},
        tax_rates: item.tax_rates?.map((rate) => resourceId(rate)!) ?? [],
        discounts: item.discounts?.map(preserveDiscount) ?? [],
      },
    ],
    metadata: phase.metadata ?? {},
    proration_behavior: "none",
    ...(phase.currency === null ? {} : { currency: phase.currency }),
    ...(phase.collection_method === null ? {} : { collection_method: phase.collection_method }),
    ...(phase.default_payment_method === null
      ? {}
      : { default_payment_method: resourceId(phase.default_payment_method) }),
    default_tax_rates: phase.default_tax_rates?.map((rate) => resourceId(rate)!) ?? [],
    ...(phase.description === null ? {} : { description: phase.description }),
    ...(phase.discounts === null ? {} : { discounts: phase.discounts.map(preserveDiscount) }),
    ...(phase.billing_cycle_anchor === null
      ? {}
      : { billing_cycle_anchor: phase.billing_cycle_anchor }),
    ...(phase.automatic_tax === undefined
      ? {}
      : {
          automatic_tax: {
            enabled: phase.automatic_tax.enabled,
            ...(phase.automatic_tax.liability === null
              ? {}
              : {
                  liability: {
                    type: phase.automatic_tax.liability.type,
                    ...(phase.automatic_tax.liability.account === undefined
                      ? {}
                      : {
                          account: resourceId(phase.automatic_tax.liability.account),
                        }),
                  },
                }),
          },
        }),
  };
}
