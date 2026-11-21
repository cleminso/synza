import * as Schema from "effect/Schema";

// @lat: [[billingApi#Purchase request identity and reentry]]
/** Lasting caller intent, separate from prunable provider request steps. */
export const CapturedIntentSchema = Schema.Struct({
  planId: Schema.String,
  frontendBase: Schema.optionalKey(Schema.String),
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
