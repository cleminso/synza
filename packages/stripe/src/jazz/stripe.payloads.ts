import { Option, Schema } from "effect";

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
// Upgrade recovery binds the original source obligation and billing clock,
// independently of mutable Subscription state and later invoice observations.
export const UpgradeContextSchema = Schema.Struct({
  sourceOperationId: Schema.String,
  sourceInvoiceId: Schema.String,
  periodStartsAt: Schema.Int,
  periodEndsAt: Schema.Int,
  billingCycleAnchor: Schema.Int,
});
export type UpgradeContext = typeof UpgradeContextSchema.Type;

export const UpgradeParametersSchema = Schema.Struct({
  payment_behavior: Schema.Literal("pending_if_incomplete"),
  proration_behavior: Schema.Literal("always_invoice"),
  billing_cycle_anchor: Schema.Struct({ type: Schema.Literal("unchanged") }),
  proration_date: Schema.Int,
  items: Schema.Tuple([
    Schema.Struct({ id: Schema.String, price: Schema.String, quantity: Schema.Literal(1) }),
  ]),
  metadata: Schema.Record(Schema.String, Schema.String),
});

// @lat: [[stripeSchema#Stripe tables#Retained request context]]
/** Recovery-needed requests, not history. Reuse and match entries by requestId, not position. */
export const RequestStepSchema = Schema.Struct({
  /** Local source evidence; never sent as Stripe wire parameters. */
  upgradeContext: Schema.optionalKey(UpgradeContextSchema),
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
  /** The original synchronization sender returned and cannot issue another SDK attempt. */
  senderFinishedAt: Schema.optionalKey(requestTimestamp),
  /** Distinguish owned empty values from removed keys with the same wire value. */
  ownedEmptyMetadataKeys: Schema.optionalKey(Schema.Array(Schema.String)),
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
});
export type RequestStep = typeof RequestStepSchema.Type;
export const RetainedRequestsSchema = Schema.Array(RequestStepSchema);

const decodeRequestDate = Schema.decodeUnknownOption(Schema.DateFromString);
const retainedRequestTimestamp = requestTimestamp.check(
  Schema.makeFilter(
    (value) => Option.exists(decodeRequestDate(value), (date) => date.toISOString() === value),
    { message: "Expected a valid canonical UTC instant" },
  ),
);

// @lat: [[stripeSchema#Stripe tables#Retained request context]]
// Read validation must not change the raw schema used to generate Jazz JSON.
export const RetainedRequestsReadSchema = Schema.Array(
  Schema.Struct({
    ...RequestStepSchema.fields,
    firstAttemptAt: Schema.optionalKey(retainedRequestTimestamp),
    senderFinishedAt: Schema.optionalKey(retainedRequestTimestamp),
    outcomeObservedAt: Schema.optionalKey(retainedRequestTimestamp),
  }),
);

// @lat: [[stripeExecution#Customer removal coordination]]
// Inventory survives deletion of the remote Customer. Results stay in retainedRequests.
export const RemovalCleanupSchema = Schema.Struct({
  discoveryComplete: Schema.Boolean,
  checkoutSessionIds: Schema.Array(Schema.String),
  scheduleIds: Schema.Array(Schema.String),
  subscriptionIds: Schema.Array(Schema.String),
});
export type RemovalCleanup = typeof RemovalCleanupSchema.Type;

// @lat: [[billingApi#Purchase request identity and reentry]]
/** Lasting caller intent, separate from prunable provider request steps. */
export const CapturedIntentSchema = Schema.Struct({
  planId: Schema.String,
  returnUrlBase: Schema.optionalKey(Schema.String),
  successUrl: Schema.String,
  cancelUrl: Schema.String,
});
export type CapturedIntent = typeof CapturedIntentSchema.Type;

/** Per-item provider periods do not establish accepted access coverage. */
export const ItemPeriodSchema = Schema.Struct({
  subscriptionItemId: Schema.String,
  periodStartAt: Schema.String,
  periodEndAt: Schema.String,
});
export type ItemPeriod = typeof ItemPeriodSchema.Type;
export const ItemPeriodsSchema = Schema.Array(ItemPeriodSchema);

/** Invoice-owned allocation, not an independently managed payment. */
export const PaymentSummarySchema = Schema.Struct({
  invoicePaymentId: Schema.String,
  // The adapter still validates payment kinds against its selected provider API.
  paymentType: Schema.String,
  paymentId: Schema.String,
  status: Schema.Literals(["open", "paid", "canceled"]),
  /** Exact minor-unit integer text, not a floating-point amount. */
  amountPaid: Schema.NullOr(Schema.String),
});
export type PaymentSummary = typeof PaymentSummarySchema.Type;
export const PaymentSummariesSchema = Schema.Array(PaymentSummarySchema);

// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
// The operation already owns the Customer, Subscription, and immutable version.
// These are matching facts, not another copy of the commercial terms or coverage.
export const AppliedTermsSchema = Schema.Struct({
  subscriptionItemId: Schema.NonEmptyString,
  priceId: Schema.NonEmptyString,
});
export type AppliedTerms = typeof AppliedTermsSchema.Type;

const invoiceLine = Schema.Struct({
  lineId: Schema.NonEmptyString,
  operationId: Schema.String.check(Schema.isUUID()),
  assignmentId: Schema.NullOr(Schema.String.check(Schema.isUUID())),
  subscriptionId: Schema.NonEmptyString,
  subscriptionItemId: Schema.NonEmptyString,
  priceId: Schema.NonEmptyString,
  periodStartsAt: requestTimestamp,
  periodEndsAt: requestTimestamp,
  proration: Schema.Boolean,
});
// @lat: [[stripeSchema#Stripe tables#Invoice summary]]
// One invoice may span assignments. Never infer attribution from the newest
// operation sharing a provider Subscription.
export const InvoiceLineEvidenceSchema = Schema.Array(invoiceLine);
export type InvoiceLineEvidence = typeof InvoiceLineEvidenceSchema.Type;
export const InvoiceLineEvidenceReadSchema = Schema.Array(
  Schema.Struct({
    ...invoiceLine.fields,
    periodStartsAt: retainedRequestTimestamp,
    periodEndsAt: retainedRequestTimestamp,
  }),
).check(
  Schema.makeFilter(
    (lines) =>
      new Set(lines.map((line) => line.lineId)).size === lines.length &&
      lines.every((line) => line.periodStartsAt < line.periodEndsAt),
    { message: "Expected unique lines and ordered service periods" },
  ),
);

// @lat: [[stripeSchema#Stripe tables#Saved payment method]]
/** Validate the native card columns together before accepting a projection. */
export const CardSummarySchema = Schema.Struct({
  type: Schema.String,
  cardBrand: Schema.NullOr(Schema.String),
  cardLast4: Schema.NullOr(Schema.String),
  cardExpMonth: Schema.NullOr(Schema.Int),
  cardExpYear: Schema.NullOr(Schema.Int),
}).check(
  Schema.makeFilter(
    (value) => {
      const fields = [value.cardBrand, value.cardLast4, value.cardExpMonth, value.cardExpYear];
      return (
        fields.every((field) => field === null) ||
        (value.type === "card" && fields.every((field) => field !== null))
      );
    },
    { message: "Card fields must be present together for a card or null together" },
  ),
);
export type CardSummary = typeof CardSummarySchema.Type;
