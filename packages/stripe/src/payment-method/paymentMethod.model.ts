import { Schema } from "effect";

// @lat: [[stripeSchema#Stripe tables#Saved payment method]]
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
