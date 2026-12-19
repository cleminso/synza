/* Return the Stripe SDK action for a verified payment that needs authentication. */
import { Schema } from "effect";

// @lat: [[billingApi#Shared representations]]
const nonBlank = Schema.String.check(Schema.isPattern(/\S/));
export const authenticationSchema = Schema.Struct({
  type: Schema.Literal("use_stripe_sdk"),
  paymentIntentId: nonBlank,
  clientSecret: nonBlank,
});
export type StripeAuthenticationAction = typeof authenticationSchema.Type;
export function authenticationAction(
  paymentIntentId: string,
  clientSecret: string,
): StripeAuthenticationAction {
  return { type: "use_stripe_sdk", paymentIntentId, clientSecret };
}
