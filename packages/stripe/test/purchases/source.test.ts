import type Stripe from "stripe";
import { describe, expect, it } from "vitest";

import { captureScheduleSourcePhase } from "../../src/purchases/source.ts";

const context = {
  boundary: 200,
  livemode: false,
  stripeCustomerId: "cus_source",
  sourceSubscriptionId: "sub_source",
  sourcePriceId: "price_source",
};

function schedule() {
  return {
    status: "active",
    livemode: false,
    customer: "cus_source",
    subscription: "sub_source",
    current_phase: { start_date: 100 },
    phases: [
      {
        start_date: 100,
        end_date: 200,
        items: [
          {
            price: "price_source",
            quantity: 1,
            metadata: { item: "kept" },
            tax_rates: [{ id: "txr_item" }],
            discounts: [{ discount: null, promotion_code: null, coupon: { id: "coupon_item" } }],
            billing_thresholds: null,
          },
        ],
        metadata: { phase: "kept" },
        add_invoice_items: [],
        application_fee_percent: null,
        billing_thresholds: null,
        invoice_settings: null,
        on_behalf_of: null,
        transfer_data: null,
        trial_end: null,
        trial: false,
        currency: null,
        collection_method: null,
        default_payment_method: null,
        default_tax_rates: [],
        description: null,
        discounts: null,
        billing_cycle_anchor: null,
      },
    ],
  } as unknown as Stripe.SubscriptionSchedule;
}

describe("captured schedule source", () => {
  // @lat: [[stripeExecution#Subscription change coordination]]
  it("preserves supported settings and field presence", () => {
    const source = captureScheduleSourcePhase(schedule(), context);
    expect(source).toEqual({
      start_date: 100,
      end_date: 200,
      items: [
        {
          price: "price_source",
          quantity: 1,
          metadata: { item: "kept" },
          tax_rates: ["txr_item"],
          discounts: [{ coupon: "coupon_item" }],
        },
      ],
      metadata: { phase: "kept" },
      proration_behavior: "none",
      default_tax_rates: [],
    });
    expect(source).not.toHaveProperty("currency");
    expect(source).not.toHaveProperty("discounts");
  });

  it("rejects unsupported source settings instead of dropping them", () => {
    const input = schedule();
    input.phases[0]!.application_fee_percent = 10;
    expect(() => captureScheduleSourcePhase(input, context)).toThrow();
  });

  it("rejects a source phase outside the captured binding", () => {
    expect(() =>
      captureScheduleSourcePhase(schedule(), {
        ...context,
        sourcePriceId: "price_other",
      }),
    ).toThrow();
  });
});
