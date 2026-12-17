/* Share billing command fields while each entry point controls Customer identity and optional keys. */
import { Schema } from "effect";

export const purchaseFields = {
  planId: Schema.NonEmptyString,
  purchaseId: Schema.String.check(Schema.isUUID()),
  forceCheckout: Schema.Boolean,
  successUrl: Schema.String,
  cancelUrl: Schema.String,
};
