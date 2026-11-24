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
// Kind selects processing; both variants use the same encoding version.
const lifecycleInput = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("lifecycle"),
  webhookIdentities: WebhookIdentitiesSchema,
});

// @lat: [[stripeSchema#Stripe tables#Webhook event]]
// Only this explicit variant can continue a scheduled Free operation. Resolve
// its assignment and boundary from the original operation, not copied intent.
const scheduledFreeInput = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("scheduledFree"),
  webhookIdentities: Schema.Struct({
    ...WebhookIdentitiesSchema.fields,
    type: Schema.Literals(["customer.subscription.updated", "customer.subscription.deleted"]),
  }),
});

export const WebhookProcessingInputSchema = Schema.Union([lifecycleInput, scheduledFreeInput]);
export type WebhookProcessingInput = typeof WebhookProcessingInputSchema.Type;

export const sameWebhookProcessingInput = Schema.toEquivalence(WebhookProcessingInputSchema);
