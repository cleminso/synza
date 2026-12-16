/* Return the Stripe SDK action for a verified payment that needs authentication. */
// @lat: [[billingApi#Shared representations]]
export function authenticationAction(paymentIntentId: string, clientSecret: string) {
  return { type: "use_stripe_sdk", paymentIntentId, clientSecret } as const;
}
