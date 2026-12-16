/* Share billing command fields while each entry point controls Customer identity and optional keys. */
import { Schema } from "effect";

const checkout = {
  forceCheckout: Schema.Boolean,
  successUrl: Schema.String,
  cancelUrl: Schema.String,
};

export const purchaseFields = {
  planId: Schema.NonEmptyString,
  purchaseId: Schema.String.check(Schema.isUUID()),
  ...checkout,
};

export const subscriptionOptions = {
  interval: Schema.Literals(["month", "year"]),
  intervalCount: Schema.Int.check(Schema.isGreaterThan(0)),
  timing: Schema.Literals(["immediate", "periodEnd"]),
  ...checkout,
};
