import { schema as s } from "jazz-tools";

import { pendingActionColumns } from "#internal/pendingAction.ts";
// Lookup indexes and relationships do not enforce uniqueness or ownership.
// Provider observations do not grant Core access or prove qualifying settlement.
// Missing request context prevents safe retry. Frozen parameters must exclude secrets
// and preserve exact wire values. Monetary JSON uses decimal integer text,
// never request parameters as a substitute for verified payment evidence.
export const stripeTables = {
  /** Stripe Customer associations and confirmed outbound profile checkpoints. */
  synza_stripe_customer: s
    .table(
      {
        /** Internal Core Customer reference, not the public Customer ID. */
        customerId: s.uuid(),
        /** Confirmed remote association; absent while creation is unresolved. */
        stripeCustomerId: s.string().optional(),
        /** Last email confirmed by successful outbound synchronization. */
        syncedEmail: s.string().optional(),
        /** Last name confirmed by successful outbound synchronization. */
        syncedName: s.string().optional(),
        /** Last confirmed host-owned metadata, not all remote metadata. */
        syncedMetadata: s
          .json({
            type: "object",
            additionalProperties: { type: "string" },
          })
          .optional(),
        /** Establishes a checkpoint even when confirmed profile values are cleared. */
        profileSyncedAt: s.timestamp().optional(),
        /** Observed Customer-level invoice default, not the method used by every payment. */
        defaultPaymentMethodId: s.string().optional(),
        /** Accepted Customer-default observation; fences provider reads. */
        paymentDefaultRevision: s.uuid().optional(),
        /** Associated Stripe TestClock, when testing uses one. */
        testClockId: s.string().optional(),
        /** Last observed simulated Stripe time. */
        frozenTime: s.timestamp().optional(),
        /** One pending sender on this association; no historical request bodies. */
        ...pendingActionColumns(),
        pendingActionKind: s
          .enum(
            "createCustomer",
            "syncCustomer",
            "expireCheckout",
            "cancelSchedule",
            "deleteCustomer",
          )
          .optional(),
        pendingAccountId: s.string().optional(),
        pendingLivemode: s.boolean().optional(),
        pendingTargetId: s.string().optional(),
        pendingResultId: s.string().optional(),
        pendingSyncEmail: s.string().optional(),
        pendingSyncName: s.string().optional(),
        pendingSyncMetadata: s
          .json({
            type: ["object", "null"],
            additionalProperties: { type: "string" },
          })
          .optional(),
        pendingRemovedMetadataKeys: s.array(s.string()).optional(),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
        /** Last accepted provider observation, separate from the outbound checkpoint. */
        syncedAt: s.timestamp().optional(),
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
        /** Intended Core billing identity. */
        customerId: s.uuid(),
        /** Captured exact target; later publication does not redirect this operation. */
        planVersionId: s.uuid(),
        /** Immutable normalized billing intent for same-operation reentry. */
        requestedTransition: s.enum("selectPlan", "resume"),
        /** Lasting Customer-scoped purchase identity, not a Stripe retry key. */
        requestKey: s.string().optional(),
        /** Logical Plan input for self-contained billing-identity replay. */
        requestedPlanId: s.string().optional(),
        /** Immutable original destination, present or absent together. */
        accountId: s.string().optional(),
        livemode: s.boolean().optional(),
        /** Verified original upgrade request and invoice, accepted together. */
        upgradeRequestId: s.uuid().optional(),
        upgradeInvoiceId: s.string().optional(),
        /** Original schedule identity; observed linkage below can later clear. */
        originalScheduleId: s.string().optional(),
        scheduleCreateRequestId: s.uuid().optional(),
        scheduleUpdateRequestId: s.uuid().optional(),
        /** Verified original source period-end cancellation. */
        sourceCancellationRequestId: s.uuid().optional(),
        /** Local outcome; accepted scheduling does not establish target activation. */
        outcome: s.enum(
          "unresolved",
          "scheduled",
          "accepted",
          "confirmedFailure",
          "terminalUnpaid",
        ),
        /** Most recent accepted outcome decision. */
        outcomeRecordedAt: s.timestamp().optional(),
        /** Sanitized pending, blocked, or terminal explanation. */
        outcomeReason: s.string().optional(),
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
        /** Original Core assignment for replacement work. */
        sourceAssignmentId: s.uuid().optional(),
        /** Resulting Core assignment once local acceptance is established. */
        resultAssignmentId: s.uuid().optional(),
        /** Checkout belonging to this original operation. */
        checkoutSessionId: s.string().optional(),
        /** Provider start date, including any provider backdating. */
        startedAt: s.timestamp().optional(),
        /** Observed scheduled provider cancellation. */
        cancelAt: s.timestamp().optional(),
        /** Provider cancellation history, not Core assignment end. */
        canceledAt: s.timestamp().optional(),
        /** Observed provider termination. */
        endedAt: s.timestamp().optional(),
        /** Observed period of the exact applied item, not paid access coverage. */
        currentPeriodStartAt: s.timestamp().optional(),
        currentPeriodEndAt: s.timestamp().optional(),
        /** Verified matching identities; immutable version retains commercial terms. */
        appliedSubscriptionItemId: s.string().optional(),
        appliedPriceId: s.string().optional(),
        /** Observed Subscription-level invoice default. */
        defaultPaymentMethodId: s.string().optional(),
        /** Accepted target Subscription-default observation; fences provider reads. */
        paymentDefaultRevision: s.uuid().optional(),
        /** Source provider Subscription, distinct from the target Subscription above. */
        sourceSubscriptionId: s.string().optional(),
        /** Immutable first verified source preparation, before provider mutations. */
        preparedSourceOperationId: s.uuid().optional(),
        preparedSourceItemId: s.string().optional(),
        preparedSourcePriceId: s.string().optional(),
        preparedSourceInvoiceId: s.string().optional(),
        preparedSourcePeriodStartsAt: s.timestamp().optional(),
        preparedSourcePeriodEndsAt: s.timestamp().optional(),
        preparedSourceBillingCycleAnchorAt: s.timestamp().optional(),
        /** One pending action; stable intent and verified resource bindings remain above. */
        ...pendingActionColumns(),
        pendingActionKind: s
          .enum(
            "checkout",
            "releaseSchedule",
            "clearCancellation",
            "configureCardCollection",
            "upgrade",
            "createSchedule",
            "updateSchedule",
            "cancelAtPeriodEnd",
          )
          .optional(),
        pendingTargetId: s.string().optional(),
        pendingPriceId: s.string().optional(),
        pendingProductId: s.string().optional(),
        pendingSuccessUrl: s.string().optional(),
        pendingCancelUrl: s.string().optional(),
        pendingProrationSecond: s.int().optional(),
        /** Temporary supported source-phase snapshot, not the schedule request envelope. */
        pendingSourcePhase: s.json().optional(),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
        /** Last accepted provider observation. */
        syncedAt: s.timestamp().optional(),
      },
      {
        /** Intended Core billing identity. */
        customer: s.rel("synza_customers", "customerId"),
        /** Captured exact target Plan version. */
        planVersion: s.rel("synza_products", "planVersionId"),
        /** Original assignment, independent of the remote Subscription lifecycle. */
        sourceAssignment: s.rel("synza_subscriptions", "sourceAssignmentId"),
        /** Accepted resulting assignment. */
        resultAssignment: s.rel("synza_subscriptions", "resultAssignmentId"),
      },
    )
    .indexOnly([
      "customerId",
      "sourceAssignmentId",
      "checkoutSessionId",
      "subscriptionId",
      "subscriptionScheduleId",
    ])
    .compositeIndex(["customerId", "requestKey"]),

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
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
        /** Last accepted invoice and payment projection refresh. */
        syncedAt: s.timestamp().optional(),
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
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
        /** Last accepted provider association observation. */
        syncedAt: s.timestamp().optional(),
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
        kind: s.enum(
          "lifecycle",
          "invoicePaid",
          "schedule",
          "checkoutCompleted",
          "upgrade",
          "invoice",
          "paymentMethod",
          "paymentDefault",
        ),
        stripeCustomerId: s.string().optional(),
        subscriptionId: s.string().optional(),
        operationId: s.string().optional(),
        planVersionId: s.string().optional(),
        checkoutSessionId: s.string().optional(),
        invoiceId: s.string().optional(),
        /** Signed Event request key, not metadata correlation. */
        requestKey: s.string().optional(),
        metadataRequestId: s.string().optional(),
        observePaymentDefault: s.boolean().optional(),
        scheduleId: s.string().optional(),
        releasedSubscriptionId: s.string().optional(),
        /** Indexed signed method identity; terminal facts survive Customer removal. */
        paymentMethodId: s.string().optional(),
        /** Local scheduling state; neither receipt nor an active claim proves completion. */
        status: s.enum("pending", "processing", "processed", "blocked"),
        /** Next eligible pending attempt; null outside pending work. */
        nextAttemptAt: s.timestamp().optional(),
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
        /** Accepted successful completion, never the time of a failed attempt. */
        processedAt: s.timestamp().optional(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
      },
      {},
    )
    .indexOnly(["eventId"])
    .compositeIndex(["paymentMethodId", "type"])
    .compositeIndex(["invoiceId", "type"])
    .compositeIndex(["status", "nextAttemptAt"])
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
        ...pendingActionColumns(),
        pendingActionKind: s.enum("createProduct", "updateProduct", "createPrice").optional(),
        pendingProductName: s.string().optional(),
        pendingResultId: s.string().optional(),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
        /** Last accepted mapping observation; not a complete-readiness flag. */
        syncedAt: s.timestamp().optional(),
      },
      {
        /** Exact Core Plan version supplying commercial terms. */
        planVersion: s.rel("synza_products", "planVersionId"),
      },
    )
    .indexOnly(["planVersionId", "planId"]),
};
