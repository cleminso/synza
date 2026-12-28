/* Validate server credentials and create the Stripe client used by Synza. */
import { Result, Schema, SchemaIssue } from "effect";
import Stripe from "stripe";

import type { PaymentProvider } from "synza/provider";

import type { StripeAuthenticationAction } from "#payment-method/authentication.ts";
import { stripeProvider } from "#setup/provider.ts";

export type { StripeAuthenticationAction };
export { apiVersion } from "#setup/protocol.ts";

// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
export function stripe(options: StripeOptions): PaymentProvider<StripeAuthenticationAction> {
  const decoded = decode(options);
  if (Result.isFailure(decoded)) {
    const field = SchemaIssue.makeFormatterStandardSchemaV1()(decoded.failure.issue).issues[0]
      ?.path?.[0];
    throw new Error(
      typeof field === "string"
        ? `Invalid Stripe configuration at stripe.${field}`
        : "Invalid Stripe configuration",
    );
  }
  const { secretKey, ...settings } = decoded.success;
  return stripeProvider({ ...settings, client: new Stripe(secretKey) });
}

const nonBlank = Schema.String.check(Schema.isPattern(/\S/));
const Options = Schema.Struct({
  secretKey: nonBlank,
  account: nonBlank,
  livemode: Schema.Boolean,
  webhookSecret: nonBlank,
});
export type StripeOptions = typeof Options.Type;
const decode = Schema.decodeUnknownResult(Options, { onExcessProperty: "error" });
