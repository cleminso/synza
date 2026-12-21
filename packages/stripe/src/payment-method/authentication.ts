/* Return the Stripe SDK action for a verified payment that needs authentication. */
import { Schema } from "effect";

import { isStripeAuthenticationAction } from "synza/provider";
import type { StripeAuthenticationAction } from "synza/provider";

// @lat: [[billingApi#Shared representations]]
export const authenticationSchema = Schema.declare(isStripeAuthenticationAction);
export type { StripeAuthenticationAction };
export function authenticationAction(
  paymentIntentId: string,
  clientSecret: string,
): StripeAuthenticationAction {
  return { type: "use_stripe_sdk", paymentIntentId, clientSecret };
}
