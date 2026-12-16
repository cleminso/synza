import { schema as s } from "jazz-tools";

export const stripeTables = {
  /** Maps native Synza Customers to Stripe Customers. */
  synza_stripe_customer: s
    .table(
      {
        /** Native `synza_customer.id`. */
        customerId: s.uuid(),
        stripeCustomerId: s.string().optional(),
        /** Last observed Stripe Customer email. */
        stripeEmail: s.string().optional(),
        /** Last observed Stripe Customer name. */
        stripeName: s.string().optional(),
      },
      {
        customer: s.rel("synza_customer", "customerId"),
      },
    )
    .indexOnly(["customerId", "stripeCustomerId"]),

  /**
   * Maps Plan versions to accepted Products and Prices.
   * @remarks Versions may share a Product or Price.
   */
  synza_stripe_plan: s
    .table(
      {
        /** Native `synza_plan_version.id`. */
        planVersionId: s.uuid(),
        /** Retained billing interval mapped to this Stripe Price. */
        billingInterval: s.enum("month", "year", "once"),
        /** Required for recurring choices; omitted for one-time choices. */
        billingIntervalCount: s.int().optional(),
        stripeProductId: s.string(),
        stripePriceId: s.string(),
      },
      {
        planVersion: s.rel("synza_plan_version", "planVersionId"),
      },
    )
    .indexOnly(["planVersionId", "stripePriceId"])
    .compositeIndex(["planVersionId", "billingInterval", "billingIntervalCount"]),

  /** One prospective or known Stripe Subscription, reused across local replacements. */
  synza_stripe_subscription: s
    .table(
      {
        /** Native `synza_stripe_customer.id`. */
        stripeCustomerMappingId: s.uuid(),
        /** The accepted Start route survives a lost creation response. */
        paymentRoute: s.enum("direct", "checkout"),
        /** An unchanged lifecycle confirmation also invalidates earlier provider reads. */
        observationRevision: s.int().default(0),
        /** External ID; absent before provider creation completes. */
        stripeSubscriptionId: s.string().optional(),
        /**
         * Local assignment used for lifecycle handling; absent before activation.
         * @remarks Retain the last paid assignment after access ends.
         */
        currentAssignmentId: s.uuid().optional(),
        /** Confirmed future selection; clear when its Schedule is released or replaced. */
        scheduledSubscriptionId: s.uuid().optional(),
        /** Exact local target awaiting provider application or Checkout completion. */
        pendingSubscriptionId: s.uuid().optional(),
        /** External ID of the item bound to the accepted terms. */
        stripeSubscriptionItemId: s.string().optional(),
        /** Current Synza-owned external Schedule linkage. */
        stripeSubscriptionScheduleId: s.string().optional(),
        /** Last accepted provider observation for billingStatus; not access authority. */
        status: s
          .enum(
            "incomplete",
            "incomplete_expired",
            "trialing",
            "active",
            "past_due",
            "canceled",
            "unpaid",
            "paused",
          )
          .optional(),
        trialEndsAt: s.timestamp().optional(),
        /** Observed bound-item period, not an access or allowance deadline. */
        currentPeriodStartAt: s.timestamp().optional(),
        currentPeriodEndAt: s.timestamp().optional(),
        cancelAtPeriodEnd: s.boolean().optional(),
        /** Planned provider cancellation; not proof of termination. */
        cancelAt: s.timestamp().optional(),
        /** Observed actual provider end, distinct from local cutoff or ineligibility. */
        endedAt: s.timestamp().optional(),
        /** Known payment resources correlated to the pending exact local selection. */
        stripeCheckoutSessionId: s.string().optional(),
        stripeInvoiceId: s.string().optional(),
      },
      {
        stripeCustomerMapping: s.rel("synza_stripe_customer", "stripeCustomerMappingId"),
        currentAssignment: s.rel("synza_subscription", "currentAssignmentId"),
        scheduledSubscription: s.rel("synza_subscription", "scheduledSubscriptionId"),
        pendingSubscription: s.rel("synza_subscription", "pendingSubscriptionId"),
      },
    )
    .indexOnly([
      "stripeCustomerMappingId",
      "stripeSubscriptionId",
      "currentAssignmentId",
      "scheduledSubscriptionId",
      "pendingSubscriptionId",
      "stripeCheckoutSessionId",
      "stripeInvoiceId",
      "stripeSubscriptionScheduleId",
    ]),

  /** Stripe payment references and observations. */
  synza_stripe_purchase: s
    .table({
      purchaseId: s.uuid(),
      /** Selected before dispatch. A lost response can leave both Stripe IDs unknown. */
      paymentRoute: s.enum("direct", "checkout"),
      stripeCheckoutSessionId: s.string().optional(),
      stripePaymentIntentId: s.string().optional(),
      /** Collected amount in Stripe minor units (cents for USD/EUR); absent when unknown. */
      amount: s.bigint().optional(),
    })
    .indexOnly(["purchaseId", "stripeCheckoutSessionId", "stripePaymentIntentId"]),

  /** Best-effort invoice display, not payment or activation evidence. */
  synza_stripe_invoice: s
    .table(
      {
        /** Native `synza_customer.id`. */
        customerId: s.uuid(),
        stripeInvoiceId: s.string(),
        /** Provider creation time, distinct from native `$createdAt`. */
        createdAt: s.timestamp(),
        /** Provider invoice window; not exact service coverage. */
        periodStartAt: s.timestamp(),
        periodEndAt: s.timestamp(),
        /** Currency code for all invoice amounts. */
        currency: s.string(),
        /** Invoice total in minor units; credits can make it negative. */
        amount: s.bigint(),
        /** Nonnegative paid amount in minor units. */
        amountPaid: s.bigint(),
        /** Nonnegative outstanding amount in minor units. */
        amountRemaining: s.bigint(),
        /** Printed invoice label. */
        number: s.string().optional(),
        description: s.string().optional(),
        /** Provider-hosted invoice URL. */
        hostedUrl: s.string().optional(),
        /** Last observed provider status. */
        status: s.string().optional(),
      },
      {
        customer: s.rel("synza_customer", "customerId"),
      },
    )
    .indexOnly(["customerId", "stripeInvoiceId"])
    .compositeIndex(["customerId", "createdAt"]),

  /** Card fields are all present or all absent. */
  synza_stripe_payment_method: s
    .table(
      {
        /** Native `synza_customer.id`. */
        customerId: s.uuid(),
        stripePaymentMethodId: s.string(),
        type: s.string(),
        brand: s.string().optional(),
        last4: s.string().optional(),
        expMonth: s.int().optional(),
        expYear: s.int().optional(),
        /** Whether this was the Customer's last observed default; display only. */
        isDefault: s.boolean().default(false),
      },
      {
        customer: s.rel("synza_customer", "customerId"),
      },
    )
    .indexOnly(["stripePaymentMethodId"])
    .compositeIndex(["customerId", "stripePaymentMethodId"]),

  /** Verified Stripe event receipt, processing ownership, and outcome. */
  synza_stripe_webhook_event: s
    .table({
      stripeEventId: s.string(),
      eventType: s.string(),
      /** Stripe ID from Event.data.object.id. */
      stripeResourceId: s.string(),
      status: s.enum("processing", "processed", "failed"),
      /** Selected, normalized event fields for diagnosis. */
      payload: s.json(),
      /**
       * Number of accepted processing claims, including reclaims.
       * @remarks Does not count webhook deliveries or provider retries.
       */
      attemptCount: s.int().default(0),
      /** Required while processing; clear after completion or confirmed failure. */
      claimId: s.uuid().optional(),
      /** Last accepted claim time; retain after completion or failure. */
      claimedAt: s.timestamp(),
      /** Safe code for the last confirmed processing failure. */
      lastFailureCode: s.string().optional(),
      /** Successful handling time, accepted atomically with related local effects. */
      processedAt: s.timestamp().optional(),
    })
    .indexOnly(["stripeEventId"])
    .compositeIndex(["eventType", "stripeResourceId"]),
};
