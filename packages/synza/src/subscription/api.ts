/* Decode Subscription commands for trusted and HTTP callers. */
import { Effect, Schema } from "effect";

import { failure } from "#api/failure.ts";
export type { SubscribeResult } from "./response.ts";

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

function decoder<A>(schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" });
  return (input: unknown) =>
    decode(input).pipe(Effect.mapError((cause) => failure("INVALID_INPUT", cause)));
}
