/* Validate Subscription commands and their public results. */
import { Effect, Schema } from "effect";

import { failure } from "#api/error.ts";
import type { PaymentAction } from "#provider.ts";

const fields = {
  planId: Schema.NonEmptyString,
  interval: Schema.optional(Schema.Literals(["month", "year"])),
  intervalCount: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  forceCheckout: Schema.optional(Schema.Boolean),
  successUrl: Schema.optional(Schema.String),
  cancelUrl: Schema.optional(Schema.String),
};
const command = Schema.Struct({ ...fields, customerId: Schema.NonEmptyString });
const request = Schema.Struct({ ...fields, customerId: Schema.optionalKey(Schema.NonEmptyString) });
export type SubscribeRequest = typeof request.Type;
export interface SubscribeInput<PlanId extends string = string> extends Omit<
  typeof command.Type,
  "planId"
> {
  readonly planId: PlanId;
}

export const readCommand = decoder(command);
export const readRequest = decoder(request);

const renewal = Schema.Struct({ planId: Schema.NonEmptyString, customerId: Schema.NonEmptyString });
const renewalRequest = Schema.Struct({
  planId: Schema.NonEmptyString,
  customerId: Schema.optionalKey(Schema.NonEmptyString),
});
export interface RenewalInput<PlanId extends string = string> {
  readonly planId: PlanId;
  readonly customerId: string;
}
export type RenewalRequest = typeof renewalRequest.Type;
export const readRenewal = decoder(renewal);
export const readRenewalRequest = decoder(renewalRequest);

export const cancelResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ status: Schema.Literal("scheduled") }),
  { onExcessProperty: "error" },
);
export const resumeResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ status: Schema.Literal("accepted") }),
  { onExcessProperty: "error" },
);

function decoder<A>(schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (input: unknown) =>
    decode(input).pipe(Effect.mapError((cause) => failure("INVALID_INPUT", cause)));
}

// @lat: [[subscription#Subscription results]]
function response<Action>(action: Schema.Schema<Action>) {
  const status = Schema.Literal("interaction_required");
  const invoice = Schema.optionalKey(
    Schema.Struct({
      invoiceId: Schema.NonEmptyString,
      currency: Schema.NonEmptyString,
      status: Schema.NonEmptyString,
      totalAmount: Schema.Int,
      hostedUrl: Schema.NullOr(Schema.NonEmptyString),
    }),
  );
  return Schema.Union([
    Schema.Struct({ status: Schema.Literal("accepted"), paymentUrl: Schema.Null }),
    Schema.Struct({ status: Schema.Literal("scheduled"), paymentUrl: Schema.Null }),
    Schema.Struct({
      status: Schema.Literal("pending"),
      paymentUrl: Schema.Null,
      reason: Schema.optionalKey(Schema.Literals(["customer_location", "provider", "unknown"])),
    }),
    Schema.Struct({
      status,
      paymentUrl: Schema.NonEmptyString,
      invoice,
      requiredAction: Schema.optionalKey(Schema.Never),
    }),
    Schema.Struct({
      status,
      paymentUrl: Schema.Null,
      invoice,
      requiredAction: Schema.toType(action),
    }),
  ]);
}

export type SubscribeResult<Action = PaymentAction> = ReturnType<typeof response<Action>>["Type"];

export function subscribeResponse<Action>(action: Schema.Schema<Action>) {
  return Schema.decodeUnknownEffect(response(action), { onExcessProperty: "error" });
}
