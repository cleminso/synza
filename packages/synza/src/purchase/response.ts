/* Validate the public Purchase result before sending it to the browser. */
import { Schema } from "effect";

import type { PaymentAction } from "#provider.ts";

// @lat: [[purchase#Purchase results]]
function response<Action>(action: Schema.Schema<Action>) {
  const purchaseId = Schema.String.check(Schema.isUUID());
  const status = Schema.Literal("interaction_required");
  return Schema.Union([
    Schema.Struct({
      purchaseId,
      status: Schema.Literals(["accepted", "pending"]),
      paymentUrl: Schema.Null,
    }),
    Schema.Struct({
      purchaseId,
      status,
      paymentUrl: Schema.NonEmptyString,
      requiredAction: Schema.optionalKey(Schema.Never),
    }),
    Schema.Struct({
      purchaseId,
      status,
      paymentUrl: Schema.Null,
      requiredAction: Schema.toType(action),
    }),
  ]);
}

export type PurchaseResult<Action = PaymentAction> = ReturnType<typeof response<Action>>["Type"];

// @lat: [[billingApi#Shared representations]]
export function purchaseResponse<Action>(action: Schema.Schema<Action>) {
  return Schema.decodeUnknownEffect(response(action), { onExcessProperty: "error" });
}
