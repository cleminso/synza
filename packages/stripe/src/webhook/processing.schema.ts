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
export const UpgradeLinesSchema = Schema.Array(
  Schema.Struct({
    subscriptionItemId: Schema.NonEmptyString,
    proration: Schema.Boolean,
    periodStartsAt: Schema.Int,
    periodEndsAt: Schema.Int,
  }),
);
const upgradeInput = Schema.Struct({
  ...WebhookIdentityFields,
  ...metadataFields,
  type: UpgradeEventTypeSchema,
  kind: Schema.Literal("upgrade"),
  stripeCustomerId: Schema.NonEmptyString,
  subscriptionId: Schema.NonEmptyString,
  requestKey: Schema.NullOr(Schema.NonEmptyString),
  invoiceId: Schema.NullOr(Schema.NonEmptyString),
  upgradeLines: UpgradeLinesSchema,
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
  ...metadataFields,
  type: InvoiceEventTypeSchema,
  kind: Schema.Literal("invoice"),
  stripeCustomerId: Schema.NonEmptyString,
  invoiceId: Schema.NonEmptyString,
  subscriptionId: Schema.NullOr(Schema.NonEmptyString),
  requestKey: Schema.NullOr(Schema.NonEmptyString),
}).check(
  Schema.makeFilter((input) =>
    input.subscriptionId === null
      ? input.requestKey === null &&
        input.operationId === null &&
        input.planVersionId === null &&
        input.metadataRequestId === null
      : input.type !== "invoice.deleted",
  ),
);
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
const scheduleMetadata = Schema.Struct({
  operationId: Schema.NullOr(Schema.NonEmptyString),
  planVersionId: Schema.NullOr(Schema.NonEmptyString),
  requestId: Schema.NullOr(Schema.NonEmptyString),
});
export const SchedulePhasesSchema = Schema.Array(
  Schema.Struct({
    startsAt: stripeSeconds,
    endsAt: stripeSeconds,
    items: Schema.Array(
      Schema.Struct({
        priceId: Schema.NonEmptyString,
        quantity: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      }),
    ),
    metadata: scheduleMetadata,
  }).check(Schema.makeFilter((phase) => phase.endsAt > phase.startsAt)),
);
const scheduleInput = Schema.Struct({
  ...WebhookIdentityFields,
  operationId: scheduleMetadata.fields.operationId,
  planVersionId: scheduleMetadata.fields.planVersionId,
  metadataRequestId: scheduleMetadata.fields.requestId,
  type: ScheduleEventTypeSchema,
  kind: Schema.Literal("schedule"),
  stripeCustomerId: Schema.NonEmptyString,
  requestKey: Schema.NullOr(Schema.NonEmptyString),
  scheduleId: Schema.NonEmptyString,
  subscriptionId: Schema.NullOr(Schema.NonEmptyString),
  releasedSubscriptionId: Schema.NullOr(Schema.NonEmptyString),
  scheduleStatus: Schema.Literals(["not_started", "active", "completed", "released", "canceled"]),
  scheduleEndBehavior: Schema.Literals(["release", "cancel"]),
  scheduleCanceledAt: Schema.NullOr(stripeSeconds),
  scheduleReleasedAt: Schema.NullOr(stripeSeconds),
  scheduleCompletedAt: Schema.NullOr(stripeSeconds),
  schedulePhases: SchedulePhasesSchema,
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
