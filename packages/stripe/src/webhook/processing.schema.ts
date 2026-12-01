import { Schema } from "effect";

import { stripeApiVersion } from "#internal/stripeRequest.ts";

// @lat: [[stripeSchema#Stripe tables#Webhook event]]
// Native facts come from a verified snapshot and trusted destination.
// Shape validation does not verify a signature or reconstruct historical facts.
export const WebhookIdentityFields = {
  eventId: Schema.NonEmptyString,
  type: Schema.NonEmptyString,
  apiVersion: Schema.Literal(stripeApiVersion),
  accountId: Schema.NonEmptyString,
  livemode: Schema.Boolean,
};
const lifecycleTypes = Schema.Literals([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
]);
const subscriptionFields = {
  stripeCustomerId: Schema.NonEmptyString,
  subscriptionId: Schema.NonEmptyString,
  operationId: Schema.NonEmptyString,
  planVersionId: Schema.NonEmptyString,
};
export const WebhookIdentitiesSchema = Schema.Struct({
  ...WebhookIdentityFields,
  ...subscriptionFields,
  type: lifecycleTypes,
});
const lifecycleInput = Schema.Struct({
  ...WebhookIdentitiesSchema.fields,
  kind: Schema.Literal("lifecycle"),
  observePaymentDefault: Schema.optionalKey(Schema.NullOr(Schema.Literal(true))),
});
export const PaymentMethodEventTypeSchema = Schema.Literals([
  "payment_method.attached",
  "payment_method.updated",
  "payment_method.automatically_updated",
  "payment_method.detached",
]);
const paymentMethodInput = Schema.Struct({
  ...WebhookIdentityFields,
  type: PaymentMethodEventTypeSchema,
  kind: Schema.Literal("paymentMethod"),
  paymentMethodId: Schema.NonEmptyString,
  stripeCustomerId: Schema.NullOr(Schema.NonEmptyString),
});
const paymentDefaultInput = Schema.Struct({
  ...WebhookIdentityFields,
  type: Schema.Literals([
    "customer.updated",
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.deleted",
  ]),
  kind: Schema.Literal("paymentDefault"),
  subscriptionId: Schema.NullOr(Schema.NonEmptyString),
  stripeCustomerId: Schema.NonEmptyString,
}).check(
  Schema.makeFilter((input) =>
    input.type === "customer.updated"
      ? input.subscriptionId === null
      : input.subscriptionId !== null,
  ),
);
const checkoutCompletedInput = Schema.Struct({
  ...WebhookIdentityFields,
  ...subscriptionFields,
  type: Schema.Literal("checkout.session.completed"),
  kind: Schema.Literal("checkoutCompleted"),
  checkoutSessionId: Schema.NonEmptyString,
  metadataRequestId: Schema.NonEmptyString,
});
export const UpgradeEventTypeSchema = Schema.Literals([
  "customer.subscription.pending_update_applied",
  "customer.subscription.pending_update_expired",
  "invoice.created",
  "invoice.updated",
  "invoice.finalized",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.voided",
  "invoice.marked_uncollectible",
]);
const metadataFields = {
  // Empty provider metadata values are distinct from absent keys.
  operationId: Schema.NullOr(Schema.String),
  planVersionId: Schema.NullOr(Schema.String),
  metadataRequestId: Schema.NullOr(Schema.String),
};
const upgradeInput = Schema.Struct({
  ...WebhookIdentityFields,
  ...metadataFields,
  type: UpgradeEventTypeSchema,
  kind: Schema.Literal("upgrade"),
  stripeCustomerId: Schema.NonEmptyString,
  subscriptionId: Schema.NonEmptyString,
  requestKey: Schema.NullOr(Schema.NonEmptyString),
  invoiceId: Schema.NullOr(Schema.NonEmptyString),
});
const stripeSeconds = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const InvoiceEventTypeSchema = Schema.Literals([
  "invoice.created",
  "invoice.updated",
  "invoice.finalized",
  "invoice.deleted",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.voided",
  "invoice.marked_uncollectible",
]);
const invoiceInput = Schema.Struct({
  ...WebhookIdentityFields,
  operationId: Schema.Null,
  planVersionId: Schema.Null,
  metadataRequestId: Schema.Null,
  type: InvoiceEventTypeSchema,
  kind: Schema.Literal("invoice"),
  stripeCustomerId: Schema.NonEmptyString,
  invoiceId: Schema.NonEmptyString,
  subscriptionId: Schema.Null,
  requestKey: Schema.Null,
});
// Preserve original subscription-line periods, not the invoice aggregation window.
export const InvoiceLinesSchema = Schema.Array(
  Schema.Struct({
    subscriptionItemId: Schema.NonEmptyString,
    periodStartsAt: stripeSeconds,
    periodEndsAt: stripeSeconds,
  }).check(Schema.makeFilter((line) => line.periodEndsAt > line.periodStartsAt)),
).check(Schema.isMinLength(1));
const invoicePaidInput = Schema.Struct({
  ...WebhookIdentityFields,
  ...subscriptionFields,
  type: Schema.Literal("invoice.paid"),
  kind: Schema.Literal("invoicePaid"),
  invoiceId: Schema.NonEmptyString,
  invoiceLines: InvoiceLinesSchema,
});
export const ScheduleEventTypeSchema = Schema.Literals([
  "subscription_schedule.created",
  "subscription_schedule.updated",
  "subscription_schedule.released",
  "subscription_schedule.completed",
  "subscription_schedule.canceled",
  "subscription_schedule.aborted",
]);
const scheduleInput = Schema.Struct({
  ...WebhookIdentityFields,
  operationId: Schema.NullOr(Schema.NonEmptyString),
  planVersionId: Schema.NullOr(Schema.NonEmptyString),
  metadataRequestId: Schema.NullOr(Schema.NonEmptyString),
  type: ScheduleEventTypeSchema,
  kind: Schema.Literal("schedule"),
  stripeCustomerId: Schema.NonEmptyString,
  requestKey: Schema.NullOr(Schema.NonEmptyString),
  scheduleId: Schema.NonEmptyString,
  subscriptionId: Schema.NullOr(Schema.NonEmptyString),
  releasedSubscriptionId: Schema.NullOr(Schema.NonEmptyString),
});
export const WebhookProcessingInputSchema = Schema.Union([
  lifecycleInput,
  invoicePaidInput,
  scheduleInput,
  checkoutCompletedInput,
  upgradeInput,
  invoiceInput,
  paymentMethodInput,
  paymentDefaultInput,
]);
export type WebhookProcessingInput = typeof WebhookProcessingInputSchema.Type;
export const sameWebhookProcessingInput = Schema.toEquivalence(WebhookProcessingInputSchema);
export const webhookWorkSchemas = {
  lifecycle: lifecycleInput,
  invoicePaid: invoicePaidInput,
  schedule: scheduleInput,
  checkoutCompleted: checkoutCompletedInput,
  upgrade: upgradeInput,
  invoice: invoiceInput,
  paymentMethod: paymentMethodInput,
  paymentDefault: paymentDefaultInput,
};
