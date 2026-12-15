/* Apply the Stripe API version and distinguish SDK failures from defects. */
import Stripe from "stripe";

// @lat: [[stripe#Integration scope and API version]]
export const apiVersion = "2026-11-18.endive";
export const options = { apiVersion, maxNetworkRetries: 1 } satisfies Stripe.RequestOptions;

// @lat: [[boundaries#Failures and diagnostics]]
export function stripeError(cause: unknown) {
  if (cause instanceof Stripe.errors.StripeError) return cause;
  throw cause;
}
