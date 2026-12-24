/* Return the Stripe SDK action for a verified payment that needs authentication. */
import { Schema } from "effect";

import { isStripeAuthenticationAction } from "synza/provider";
import type { StripeAuthenticationAction } from "synza/provider";

// @lat: [[billingApi#Shared representations]]
export const authenticationSchema = Schema.declare(isStripeAuthenticationAction);
export type { StripeAuthenticationAction };

// @lat: [[billingApi#Shared representations]]
export function authenticationAction(intent: {
  readonly id: string;
  readonly next_action?: { readonly type: string } | null | undefined;
  readonly client_secret?: unknown;
}): StripeAuthenticationAction | "invalidSecret" | undefined {
  if (intent.next_action?.type !== "use_stripe_sdk") return;
  const clientSecret = intent.client_secret;
  if (clientSecret == null) return;
  if (typeof clientSecret !== "string" || !clientSecret || /\s/.test(clientSecret))
    return "invalidSecret";
  return { type: "use_stripe_sdk", paymentIntentId: intent.id, clientSecret };
}
