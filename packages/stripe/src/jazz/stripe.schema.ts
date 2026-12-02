import { schema as s } from "jazz-tools";

// Lookup indexes and relationships do not enforce uniqueness or ownership.
// Provider observations do not grant Core access or prove qualifying settlement.
// Missing request context prevents safe retry. Frozen inputs exclude secrets
// and preserve exact wire values; they do not substitute for verified payment evidence.
export const stripeTables = {
  /** Stripe Customer associations, metadata ownership, and unfinished cleanup. */
  synza_stripe_customer: s
    .table(
      {
        /** Internal Core Customer reference, not the public Customer ID. */
        customerId: s.uuid(),
        /** Confirmed remote association; absent while creation is unresolved. */
        stripeCustomerId: s.string().optional(),
        /** Keys Synza must clear when absent, including keys from uncertain writes. */
        ownedMetadataKeys: s.array(s.string()).default([]),
        /** One pending sender on this association; no historical request bodies. */
        pendingRequestId: s.uuid().optional(),
        pendingSenderStopped: s.boolean().optional(),
        pendingPhase: s
          .enum(
            "createCustomer",
            "syncCustomer",
            "expireCheckout",
            "cancelSchedule",
            "deleteRequested",
            "deleteVerified",
          )
          .optional(),
        /** Immutable destination shared by all work owned by this association. */
        accountId: s.string().optional(),
        livemode: s.boolean().optional(),
        pendingTargetId: s.string().optional(),
      },
      {
        /** Core billing identity owning this association. */
        customer: s.rel("synza_customers", "customerId"),
      },
    )
    .indexOnly(["customerId", "stripeCustomerId"]),

  /**
   * Stripe operations linked to captured exact versions and local assignments.
   * Provider observations and local outcome do not prove eligibility.
   */
  synza_stripe_subscription: s
    .table(
      {
        /** Core owns captured intent and outcome; this row owns provider work. */
        purchaseId: s.uuid(),
        /** Verified original upgrade request and invoice, accepted together. */
        upgradeRequestId: s.uuid().optional(),
        upgradeInvoiceId: s.string().optional(),
        /** Original schedule identity; observed linkage below can later clear. */
        originalScheduleId: s.string().optional(),
        scheduleCreateRequestId: s.uuid().optional(),
        scheduleUpdateRequestId: s.uuid().optional(),
        /** Verified original source period-end cancellation. */
        sourceCancellationRequestId: s.uuid().optional(),
        /** Remote Subscription; several operation rows can share this ID. */
        subscriptionId: s.string().optional(),
        /** Remote schedule, when the selected operation uses one. */
        subscriptionScheduleId: s.string().optional(),
        /** Observed Stripe status, not accepted Core eligibility. */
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
        /** Verified provider setting; absence is not false. */
        cancelAtPeriodEnd: s.boolean().optional(),
        /** Checkout belonging to this original operation. */
        checkoutSessionId: s.string().optional(),
        /** Observed period of the exact applied item, not paid access coverage. */
        currentPeriodStartAt: s.timestamp().optional(),
        currentPeriodEndAt: s.timestamp().optional(),
        /** Verified matching identities; immutable version retains commercial terms. */
        appliedSubscriptionItemId: s.string().optional(),
        appliedPriceId: s.string().optional(),
        /** Every accepted current observation advances this fence, even with equal values. */
        observationRevision: s.uuid().optional(),
        /** Immutable first verified source preparation, before provider mutations. */
        preparedSourceInvoiceId: s.string().optional(),
        preparedSourcePeriodStartsAt: s.timestamp().optional(),
        preparedSourcePeriodEndsAt: s.timestamp().optional(),
        preparedSourceBillingCycleAnchorAt: s.timestamp().optional(),
        /** Completed paid prerequisites or proven never-sent Checkout during removal. */
        clearancePhase: s
          .enum(
            "scheduleReleased",
            "cancellationCleared",
            "cardCollectionConfigured",
            "removalBeforeCheckout",
          )
          .optional(),
        /** One pending action; stable intent and verified resource bindings remain above. */
        pendingRequestId: s.uuid().optional(),
        pendingFirstAttemptAt: s.timestamp().optional(),
        /** A fresh stopped revision fences observations across retries of the same request. */
        pendingSenderRevision: s.uuid().optional(),
        pendingKind: s
          .enum(
            "checkout",
            "releaseSchedule",
            "upgrade",
            "updateSchedule",
            "clearCancellation",
            "configureCardCollection",
            "createSchedule",
            "cancelAtPeriodEnd",
          )
          .optional(),
        pendingSuccessUrl: s.string().optional(),
        pendingCancelUrl: s.string().optional(),
        pendingTargetId: s.string().optional(),
        pendingProrationSecond: s.int().optional(),
        /** Frozen provider settings have variable keys; action readers validate the group. */
        pendingSourcePhase: s.json().optional(),
      },
      {
        purchase: s.rel("synza_purchases", "purchaseId"),
      },
    )
    .indexOnly(["purchaseId", "checkoutSessionId", "subscriptionId", "subscriptionScheduleId"]),

  /** Local invoice history; provider verification owns payment acceptance. */
  synza_stripe_invoice: s
    .table(
      {
        /** Core Customer resolved from the verified Stripe association. */
        customerId: s.uuid(),
        /** Remote Invoice identity, unique within the configured integration scope. */
        invoiceId: s.string(),
        /** Human-readable invoice reference, when assigned. */
        number: s.string().optional(),
        /** Provider invoice memo. */
        description: s.string().optional(),
        /** Hosted invoice URL, when available. */
        hostedUrl: s.string().optional(),
        /** Stripe creation time used to order invoice history. */
        createdAt: s.timestamp(),
        /** Invoice item-association window, not exact service coverage. */
        periodStartAt: s.timestamp(),
        /** End of the invoice item-association window. */
        periodEndAt: s.timestamp(),
        /** Last observed invoice status; a paid marker alone does not prove settlement. */
        status: s.enum("draft", "open", "paid", "uncollectible", "void").optional(),
        /** Currency of the invoice amounts. */
        currency: s.string(),
        /** Invoice total in exact minor units. */
        total: s.bigint(),
        /** Provider-observed amount paid; not proof of accepted payment coverage. */
        amountPaid: s.bigint(),
        /** Provider outstanding amount; do not derive it from total minus amountPaid. */
        amountRemaining: s.bigint(),
        /** Accepted projection token; fences provider reads prepared before another write. */
        observationRevision: s.uuid().optional(),
      },
      {
        /** Core Customer owning this invoice history. */
        customer: s.rel("synza_customers", "customerId"),
      },
    )
    .indexOnly(["invoiceId"])
    .compositeIndex(["customerId", "createdAt"]),

  /** Saved payment-method associations, separate from assignment access. */
  synza_stripe_payment_method: s
    .table(
      {
        /** Core Customer resolved from the verified provider association. */
        customerId: s.uuid(),
        /** Remote saved-method identity. */
        paymentMethodId: s.string(),
        /** Provider payment-method category. */
        type: s.string(),
        // Accept all four fields together or null together; non-card methods have nulls.
        /** Provider card brand. */
        cardBrand: s.string().optional(),
        /** Last four digits only, never the full card number. */
        cardLast4: s.string().optional(),
        /** Card expiry month. */
        cardExpMonth: s.int().optional(),
        /** Card expiry year. */
        cardExpYear: s.int().optional(),
        /** Verified detachment time; null identifies a current saved association. */
        detachedAt: s.timestamp().optional(),
        /** Accepted saved-method observation; fences provider reads. */
        observationRevision: s.uuid().optional(),
      },
      {
        /** Core Customer owning the saved association. */
        customer: s.rel("synza_customers", "customerId"),
      },
    )
    .indexOnly(["paymentMethodId"])
    .compositeIndex(["customerId", "detachedAt"]),

  // @lat: [[stripeSchema#Stripe tables#Webhook event]]
  /** Durable receipt, recovery input, scheduling, and processing ownership. */
  synza_stripe_webhook_event: s
    .table(
      {
        /** Remote delivery-processing identity. */
        eventId: s.string(),
        /** Provider notification type. */
        type: s.string(),
        /** Verified destination and Stripe snapshot API version. */
        accountId: s.string(),
        livemode: s.boolean(),
        apiVersion: s.string(),
        invoiceId: s.string().optional(),
        /** Indexed signed method identity; terminal facts survive Customer removal. */
        paymentMethodId: s.string().optional(),
        /** Normalized recovery inputs; cleared atomically at completion. */
        workKind: s
          .enum(
            "lifecycle",
            "invoicePaid",
            "schedule",
            "checkoutCompleted",
            "upgrade",
            "invoice",
            "paymentMethod",
          )
          .optional(),
        stripeCustomerId: s.string().optional(),
        subscriptionId: s.string().optional(),
        operationId: s.string().optional(),
        planVersionId: s.string().optional(),
        metadataRequestId: s.string().optional(),
        requestKey: s.string().optional(),
        scheduleId: s.string().optional(),
        releasedSubscriptionId: s.string().optional(),
        checkoutSessionId: s.string().optional(),
        /** Local scheduling state; neither receipt nor an active claim proves completion. */
        status: s.enum("pending", "processing", "processed", "blocked"),
        /** Current worker ownership, checked atomically before accepting local effects. */
        claimId: s.string().optional(),
        /** Claim acceptance time; expiry uses this time plus the internal lease duration. */
        claimedAt: s.timestamp().optional(),
        /** Accepted worker claims, including reclaims; finite retry bounds remain internal. */
        attemptCount: s.int().default(0),
        /** Stable machine reason for blocked work, separate from diagnostic text. */
        blockedReason: s.string().optional(),
        /** First verified local receipt; unchanged on reclaim. */
        receivedAt: s.timestamp(),
      },
      {},
    )
    .indexOnly(["eventId"])
    .compositeIndex(["paymentMethodId", "type"])
    .compositeIndex(["invoiceId", "type"])
    .compositeIndex(["status", "receivedAt"])
    .compositeIndex(["status", "claimedAt"]),

  // @lat: [[stripeSchema#Stripe tables#Plan version mapping]]
  /** Exact-version Product and Price mappings with retained publication recovery facts. */
  synza_stripe_product: s
    .table(
      {
        /** Logical Core Plan ID used to coordinate shared Product work. */
        planId: s.string(),
        /** Exact Core Plan version owning this mapping. */
        planVersionId: s.uuid(),
        /** Confirmed Product association, retained if later Price work fails. */
        stripeProductId: s.string().optional(),
        /** Confirmed Price association; several versions can share this ID. */
        stripePriceId: s.string().optional(),
        /** Accepted complete mapping verification, separate from partial observed IDs. */
        mappingVerifiedAt: s.timestamp().optional(),
        /** Non-expiring publisher ownership. An unknown outcome keeps this claim. */
        publicationClaim: s.uuid().optional(),
        /** Verified destination scope for the publication claim and mapping. */
        publicationScope: s.string().optional(),
        /** One best-effort publication action under the non-expiring claim. */
        pendingPhase: s.enum("product", "price").optional(),
        pendingProductName: s.string().optional(),
      },
      {
        /** Exact Core Plan version supplying commercial terms. */
        planVersion: s.rel("synza_products", "planVersionId"),
      },
    )
    .indexOnly(["planVersionId", "planId"]),
};
