/* Decode Plan selection and describe the original payment's public continuation. */
import { Data, Effect, Schema } from "effect";

import type { PaymentAction } from "#setup/provider.ts";

// @lat: [[subscription#New subscriptions#Billing cycle selection]]
const fields = {
  planId: Schema.NonEmptyString,
  interval: Schema.optional(Schema.Literals(["month", "year"])),
  intervalCount: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  forceCheckout: Schema.optional(Schema.Boolean),
  successUrl: Schema.optional(Schema.String),
  cancelUrl: Schema.optional(Schema.String),
};
const request = Schema.Struct({ ...fields, customerId: Schema.optionalKey(Schema.NonEmptyString) });
const command = Schema.Struct({ ...fields, customerId: Schema.NonEmptyString });

// @lat: [[billingApi#Operation owners]]
const endRequest = Schema.Struct({
  planId: fields.planId,
  customerId: Schema.optionalKey(Schema.NonEmptyString),
});
const endCommand = Schema.Struct({ planId: fields.planId, customerId: Schema.NonEmptyString });
export type EndCommandRequest = typeof endRequest.Type;
export interface EndInput<Id extends string = string> {
  readonly customerId: string;
  readonly planId: Id;
}
export interface CancelResult {
  readonly status: "scheduled";
}
export interface ResumeResult {
  readonly status: "accepted";
}
export const readEndRequest = decoder(endRequest);
export const readEndCommand = decoder(endCommand);

export type SubscribeRequest = typeof request.Type;
export interface SubscribeInput<Id extends string = string> extends Omit<
  typeof command.Type,
  "planId"
> {
  readonly planId: Id;
}
export interface InteractionInvoice {
  readonly invoiceId: string;
  readonly status: string;
  readonly currency: string;
  readonly hostedUrl: string | null;
  readonly totalAmount: number;
}

// @lat: [[subscription#Subscription results]]
export type SubscribeResult<Action = PaymentAction> =
  | { readonly status: "accepted"; readonly paymentUrl: null }
  | { readonly status: "scheduled"; readonly paymentUrl: null }
  | {
      readonly status: "pending";
      readonly paymentUrl: null;
      readonly reason?: "customer_location" | "provider" | "unknown";
    }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: string;
      readonly invoice?: InteractionInvoice;
      readonly requiredAction?: never;
    }
  | {
      readonly status: "interaction_required";
      readonly paymentUrl: null;
      readonly requiredAction: Action;
    };

export const readCommand = decoder(command);
export const readRequest = decoder(request);

class InvalidSubscriptionInput extends Data.TaggedError("InvalidSubscriptionInput")<{
  cause: Schema.SchemaError;
}> {}

function decoder<A>(schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (raw: unknown) =>
    decode(raw).pipe(Effect.mapError((cause) => new InvalidSubscriptionInput({ cause })));
}
