/* Return the Stripe SDK action for a verified payment that needs authentication. */
// @lat: [[billingApi#Shared representations]]
export interface StripeAuthenticationAction {
  readonly type: "use_stripe_sdk";
  readonly paymentIntentId: string;
  readonly clientSecret: string;
}
export function authenticationAction(
  paymentIntentId: string,
  clientSecret: string,
): StripeAuthenticationAction {
  return { type: "use_stripe_sdk", paymentIntentId, clientSecret };
}
