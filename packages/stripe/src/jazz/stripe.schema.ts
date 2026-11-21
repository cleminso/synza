import * as Schema from "effect/Schema";
import { schema as s } from "jazz-tools";
import {
  CapturedIntentSchema,
  CardSummarySchema,
  ItemPeriodsSchema,
  PaymentSummariesSchema,
} from "./stripe.payloads.ts";

// Consumers validate the full native card projection with this schema before writes.
export { CardSummarySchema };

/** Stored JSON uses canonical UTC ISO text, not native Date values. */
const requestTimestampPattern =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const requestTimestamp = Schema.String.check(
  Schema.isPattern(requestTimestampPattern, {
    toJsonSchema: () => ({
      format: "date-time",
      pattern: requestTimestampPattern.source,
    }),
  }),
);

// @lat: [[stripeSchema#Stripe tables#Retained request context]]
/** Recovery-needed requests, not history. Reuse and match entries by requestId, not position. */
const retainedRequests = () =>
  s
    .json(
      Schema.toStandardJSONSchemaV1(
        Schema.Array(
          Schema.Struct({
            /** Stable local request identity, distinct from the owning operation. */
            requestId: Schema.String.check(Schema.isUUID()),
            /** Known result; an HTTP 500 or 409 alone does not confirm failure. */
            outcome: Schema.Literals(["unresolved", "verifiedResult", "confirmedFailure"]),
            /** Original destination account; never API credentials. */
            accountId: Schema.optionalKey(Schema.String),
            /** Original destination mode; absence does not mean test mode. */
            livemode: Schema.optionalKey(Schema.Boolean),
            /** Original HTTP method. */
            method: Schema.optionalKey(Schema.String),
            /** Original API route, including the update target. */
            route: Schema.optionalKey(Schema.String),
            /** Original retry key, not lasting operation-completion evidence. */
            idempotencyKey: Schema.optionalKey(Schema.String),
            /** API version used by the original request. */
            apiVersion: Schema.optionalKey(Schema.String),
            /** Exact original Stripe wire parameters, not current profile or Plan values. */
            parameters: Schema.optionalKey(Schema.JsonObject),
            /** Original retry-window origin; restart does not reset it. */
            firstAttemptAt: Schema.optionalKey(requestTimestamp),
            /** Resource targeted by this request, when applicable. */
            targetResourceId: Schema.optionalKey(Schema.String),
            /** Resource observed even before local mapping acceptance. */
            observedResourceId: Schema.optionalKey(Schema.String),
            /** Time the retained outcome was established. */
            outcomeObservedAt: Schema.optionalKey(requestTimestamp),
            /** Provider error code; not sufficient to classify failure by itself. */
            errorCode: Schema.optionalKey(Schema.String),
            /** Sanitized diagnostic, never credentials or a raw signed body. */
            error: Schema.optionalKey(Schema.String),
          }),
        ),
      ),
    )
    .optional();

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
        /** Associated Stripe TestClock, when testing uses one. */
        testClockId: s.string().optional(),
        /** Last observed simulated Stripe time. */
        frozenTime: s.timestamp().optional(),
        /** Recovery-needed creation and synchronization requests with frozen parameters. */
        retainedRequests: retainedRequests(),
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
   * Draft: applied-terms, settlement, and line-level verification persistence is unfinished.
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
        /** Exact Plan input, approved frontend base, and resolved absolute return URLs. */
        capturedIntent: s.json(Schema.toStandardJSONSchemaV1(CapturedIntentSchema)).optional(),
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
        /** Per-item billing periods; these do not establish paid access coverage. */
        itemPeriods: s.json(Schema.toStandardJSONSchemaV1(ItemPeriodsSchema)).optional(),
        /** Observed Subscription-level invoice default. */
        defaultPaymentMethodId: s.string().optional(),
        /** Source provider Subscription, distinct from the target Subscription above. */
        sourceSubscriptionId: s.string().optional(),
        /** Verified source cancellation setting, not target cancellation state. */
        sourceCancelAtPeriodEnd: s.boolean().optional(),
        /** Observed source cancellation boundary. */
        sourceCancelAt: s.timestamp().optional(),
        /** Time source-cancellation evidence was accepted. */
        sourceCancellationObservedAt: s.timestamp().optional(),
        /** Retained request establishing the source cancellation, when available. */
        sourceCancellationRequestId: s.uuid().optional(),
        /** Recovery-needed Checkout, update, cancellation, and reconciliation requests. */
        retainedRequests: retainedRequests(),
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

  /** Local invoice history with invoice-owned payment allocation summaries. */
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
        /** Currency of all invoice amounts and owned payment allocations. */
        currency: s.string(),
        /** Invoice total in exact minor units. */
        total: s.bigint(),
        /** Amount credited as paid; can include nonqualifying external payments. */
        amountPaid: s.bigint(),
        /** Provider outstanding amount; do not derive it from total minus amountPaid. */
        amountRemaining: s.bigint(),
        /** Null means unobserved; an accepted empty collection means no allocations. */
        paymentSummaries: s.json(Schema.toStandardJSONSchemaV1(PaymentSummariesSchema)).optional(),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
        /** Last accepted invoice and payment projection refresh. */
        syncedAt: s.timestamp().optional(),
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
  /** Delivery scheduling and ownership; recovery input and the processor remain unfinished. */
  synza_stripe_webhook_event: s
    .table(
      {
        /** Remote delivery-processing identity. */
        eventId: s.string(),
        /** Provider notification type. */
        type: s.string(),
        /** Redacted normalized event data for diagnostics, never secrets or a raw signed body. */
        payload: s.json(Schema.toStandardJSONSchemaV1(Schema.JsonObject)).optional(),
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
        /** Sanitized latest failure diagnostic; cleared on reclaim. */
        error: s.string().optional(),
        /** First accepted local creation. */
        recordedAt: s.timestamp(),
        /** Most recent accepted local write. */
        updatedAt: s.timestamp(),
      },
      {},
    )
    .indexOnly(["eventId"])
    .compositeIndex(["status", "nextAttemptAt"])
    .compositeIndex(["status", "claimedAt"]),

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
        /** Recovery-needed Product and Price requests; capture remains best-effort. */
        retainedRequests: retainedRequests(),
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
