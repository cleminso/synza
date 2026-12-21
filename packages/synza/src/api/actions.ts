/* Describe built-in payment interactions without importing a provider SDK. */
import { exact, nonBlank, record } from "./validation.ts";

// @lat: [[billingApi#Shared representations]]
export interface StripeAuthenticationAction {
  readonly type: "use_stripe_sdk";
  readonly paymentIntentId: string;
  readonly clientSecret: string;
}

export type BrowserAction = StripeAuthenticationAction;
export const isBrowserAction = isStripeAuthenticationAction;

export function isStripeAuthenticationAction(value: unknown): value is StripeAuthenticationAction {
  return (
    record(value) &&
    exact(value, "type", "paymentIntentId", "clientSecret") &&
    value.type === "use_stripe_sdk" &&
    nonBlank(value.paymentIntentId) &&
    nonBlank(value.clientSecret)
  );
}
