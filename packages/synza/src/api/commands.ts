/* Share billing command fields while each entry point controls Customer identity and optional keys. */
import { Schema } from "effect";

export const purchaseFields = {
  planId: Schema.NonEmptyString,
  requestId: Schema.NonEmptyString,
  quantity: Schema.Int.check(Schema.isGreaterThan(0)),
  purchaseId: Schema.String.check(Schema.isUUID()),
  interaction: Schema.Literals(["interactive", "hosted", "unattended"]),
  successUrl: Schema.String,
  cancelUrl: Schema.String,
};
