import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { app } from "#jazz/bindings/jazz.generated.ts";

export function rejectCard(param: string) {
  const error = { type: "invalid_request_error", param, message: "Invalid payment method" };
  return Response.json({ error }, { status: 400 });
}

export function missingCard() {
  const error = {
    type: "invalid_request_error",
    code: "resource_missing",
    param: "id",
    message: "Missing method",
  };
  return Response.json({ error }, { status: 404 });
}

export const saveCard = Effect.fnUntraced(function* (db: JazzDb, customerId: string) {
  const [owner] = yield* db.all(app.synza_customer.where({ customerId }));
  return yield* db.serializableTransaction((tx) =>
    tx.insert(app.synza_stripe_payment_method, {
      customerId: owner.id,
      stripePaymentMethodId: "pm_card",
      type: "card",
      isDefault: true,
    }),
  );
});
