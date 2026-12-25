/* Store Stripe associations, display observations and financial evidence. */
import { schema as s } from "jazz-tools";

export const stripeTables = {
  /** Maps native Synza Customers to Stripe Customers. */
  synza_stripe_customer: s
    .table(
      {
        /** Native `synza_customer.id`. */
        synzaCustomerId: s.uuid(),
        stripeCustomerId: s.string(),
        /** Display only. A timestamp with no identifier records explicit clearance. */
        observedDefaultStripePaymentMethodId: s.string().optional(),
        preferenceObservedAt: s.timestamp().optional(),
      },
      { customer: s.rel("synza_customer", "synzaCustomerId") },
    )
    .indexOnly(["synzaCustomerId", "stripeCustomerId"]),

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
      { planVersion: s.rel("synza_plan_version", "planVersionId") },
    )
    .indexOnly(["planVersionId", "stripePriceId"])
    .compositeIndex(["planVersionId", "billingInterval", "billingIntervalCount"]),

  /**
   * Maps a Start selection to a prospective or known Stripe Subscription.
   * @remarks The native row ID is the original Start selection ID.
   */
  synza_stripe_subscription: s
    .table(
      {
        /** Native `synza_stripe_customer.id`. */
        stripeCustomerMappingId: s.uuid(),
        /** The accepted Start route survives a lost creation response. */
        paymentRoute: s.enum("direct", "checkout"),
        /** An unchanged lifecycle confirmation also invalidates earlier provider reads. */
        observationRevision: s.int().default(0),
        /** Exclusive Stripe request key for End, clearance, Schedule attachment or phase edits. */
        pendingMutation: s.string().optional(),
        /** External ID; absent before provider creation completes. */
        stripeSubscriptionId: s.string().optional(),
        /**
         * Local assignment used for lifecycle handling; absent before activation.
         * @remarks Retain the last paid assignment after access ends.
         */
        currentAssignmentId: s.uuid().optional(),
        /**
         * Native `synza_subscription.id` of the immediate paid replacement.
         * @remarks Core tracks the phase on the same selection through confirmation.
         */
        replacementSubscriptionId: s.uuid().optional(),
        /** Adjustment for the unresolved replacement, never the Start Invoice. */
        stripeReplacementInvoiceId: s.string().optional(),
        /** Verified reset anchor of the pending update, if Stripe supplied one. */
        replacementAnchorAt: s.timestamp().optional(),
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
        /** Observed trial end, not a local access cutoff. */
        trialEndsAt: s.timestamp().optional(),
        /** Observed bound-item period, not an access or allowance deadline. */
        currentPeriodStartAt: s.timestamp().optional(),
        currentPeriodEndAt: s.timestamp().optional(),
        /** Observed actual provider end, distinct from local cutoff or ineligibility. */
        endedAt: s.timestamp().optional(),
        /** Checkout Session and Invoice IDs for the original Start, retained across activation, upgrades and closure. */
        stripeCheckoutSessionId: s.string().optional(),
        stripeStartInvoiceId: s.string().optional(),
      },
      {
        stripeCustomerMapping: s.rel("synza_stripe_customer", "stripeCustomerMappingId"),
        currentAssignment: s.rel("synza_subscription", "currentAssignmentId"),
        replacement: s.rel("synza_subscription", "replacementSubscriptionId"),
      },
    )
    .indexOnly([
      "stripeCustomerMappingId",
      "stripeSubscriptionId",
      "currentAssignmentId",
      "replacementSubscriptionId",
      "stripeReplacementInvoiceId",
      "stripeCheckoutSessionId",
      "stripeStartInvoiceId",
      "stripeSubscriptionScheduleId",
    ]),

  /** Stripe payment references and observations. */
  synza_stripe_purchase: s
    .table({
      purchaseId: s.uuid(),
      stripeCheckoutSessionId: s.string().optional(),
      stripePaymentIntentId: s.string().optional(),
    })
    .indexOnly(["purchaseId", "stripeCheckoutSessionId", "stripePaymentIntentId"]),

  /** Best-effort invoice display, not payment or activation evidence. */
  synza_stripe_invoice: s
    .table(
      {
        /** Native `synza_customer.id`. */
        synzaCustomerId: s.uuid(),
        stripeInvoiceId: s.string(),
        /** Provider event time. Earlier summaries have no ordering evidence. */
        observedAt: s.timestamp().optional(),
        /** Provider creation time, distinct from native `$createdAt`. */
        createdAt: s.timestamp(),
        /** Provider invoice window; not exact service coverage. */
        periodStartAt: s.timestamp(),
        periodEndAt: s.timestamp(),
        /** Currency code for all invoice amounts. */
        currency: s.string(),
        /** Invoice total in minor units; credits can make it negative. */
        totalAmountMinorUnits: s.bigint(),
        /** Nonnegative paid amount in minor units. */
        paidAmountMinorUnits: s.bigint(),
        /** Nonnegative outstanding amount in minor units. */
        remainingAmountMinorUnits: s.bigint(),
        /** Printed invoice label. */
        number: s.string().optional(),
        description: s.string().optional(),
        /** Provider-hosted invoice URL. */
        hostedUrl: s.string().optional(),
        /** Last observed provider status. */
        status: s.string().optional(),
      },
      { customer: s.rel("synza_customer", "synzaCustomerId") },
    )
    .indexOnly(["synzaCustomerId", "stripeInvoiceId"])
    .compositeIndex(["synzaCustomerId", "createdAt"]),

  /** Card fields are all present or all absent. */
  synza_stripe_payment_method: s
    .table(
      {
        /** Native `synza_customer.id`. */
        synzaCustomerId: s.uuid(),
        stripePaymentMethodId: s.string(),
        type: s.string(),
        brand: s.string().optional(),
        last4: s.string().optional(),
        expMonth: s.int().optional(),
        expYear: s.int().optional(),
        observedAt: s.timestamp(),
      },
      { customer: s.rel("synza_customer", "synzaCustomerId") },
    )
    .indexOnly(["stripePaymentMethodId"])
    .compositeIndex(["synzaCustomerId", "stripePaymentMethodId"]),

  /** Verified Stripe event receipt and outcome. */
  synza_stripe_webhook_event: s
    .table({
      stripeEventId: s.string(),
      eventType: s.string(),
      /** Stripe ID from Event.data.object.id. */
      stripeResourceId: s.string(),
      /** Jazz preserves enum variants across migrations. Only processed is terminal. */
      status: s.enum("processing", "processed", "failed", "incomplete"),
      /** Selected facts from the first recorded delivery. Never use for verification. */
      payload: s.json(),
      /** Counts committed outcomes, not deliveries or transaction retries. */
      attemptCount: s.int().default(0),
      /** Unknown on receipts that predate outcome diagnostics. */
      firstObservedAt: s.timestamp().optional(),
      failedAt: s.timestamp().optional(),
      /** Safe code for the last confirmed processing failure. */
      lastFailureCode: s.string().optional(),
      /** Successful handling time, accepted atomically with related local effects. */
      processedAt: s.timestamp().optional(),
    })
    .indexOnly(["stripeEventId"])
    .compositeIndex(["eventType", "stripeResourceId"]),
};
