import { Schema } from "effect";
import { stripeApiVersion } from "../internal/stripeRequest.ts";

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// These identities come from a verified snapshot and trusted destination.
// Shape validation does not verify a signature or reconstruct historical facts.
export const WebhookIdentitiesSchema = Schema.Struct({
  eventId: Schema.NonEmptyString,
  type: Schema.Literal("customer.subscription.updated"),
  apiVersion: Schema.Literal(stripeApiVersion),
  accountId: Schema.NonEmptyString,
  livemode: Schema.Boolean,
  subscriptionId: Schema.NonEmptyString,
  stripeCustomerId: Schema.NonEmptyString,
  operationId: Schema.NonEmptyString,
  planVersionId: Schema.NonEmptyString,
});

// @lat: [[stripeSchema#Stripe tables#Webhook event]]
// Encoding version and Stripe API version are separate compatibility boundaries.
// Version 1 supports only the existing current-lifecycle reconciliation subset.
export const WebhookProcessingInputSchema = Schema.Struct({
  version: Schema.Literal(1),
  webhookIdentities: WebhookIdentitiesSchema,
});
export type WebhookProcessingInput = typeof WebhookProcessingInputSchema.Type;

export const sameWebhookProcessingInput = Schema.toEquivalence(WebhookProcessingInputSchema);
