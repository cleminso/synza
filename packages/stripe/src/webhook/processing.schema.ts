import { Schema } from "effect";

import { stripeApiVersion } from "#internal/stripeRequest.ts";

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// These identities come from a verified snapshot and trusted destination.
// Shape validation does not verify a signature or reconstruct historical facts.
export const WebhookIdentitiesSchema = Schema.Struct({
  eventId: Schema.NonEmptyString,
  type: Schema.Literals([
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.deleted",
  ]),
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
// Kind selects processing; variants use the same encoding version.
const lifecycleInput = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("lifecycle"),
  webhookIdentities: WebhookIdentitiesSchema,
  // Older retained inputs did not request the separate default projection.
  observePaymentDefault: Schema.optionalKey(Schema.Literal(true)),
});

export const PaymentMethodEventTypeSchema = Schema.Literals([
  "payment_method.attached",
  "payment_method.updated",
  "payment_method.automatically_updated",
  "payment_method.detached",
]);
const paymentMethodInput = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("paymentMethod"),
  paymentMethodId: Schema.NonEmptyString,
  detached: Schema.Boolean,
  webhookIdentities: Schema.Struct({
    eventId: Schema.NonEmptyString,
    type: PaymentMethodEventTypeSchema,
    apiVersion: Schema.Literal(stripeApiVersion),
    accountId: Schema.NonEmptyString,
    livemode: Schema.Boolean,
    stripeCustomerId: Schema.NullOr(Schema.NonEmptyString),
  }),
}).check(
  Schema.makeFilter(
    (input) => input.detached === (input.webhookIdentities.type === "payment_method.detached"),
  ),
);
const paymentDefaultInput = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("paymentDefault"),
  resource: Schema.Literals(["customer", "subscription"]),
  subscriptionId: Schema.NullOr(Schema.NonEmptyString),
  webhookIdentities: Schema.Struct({
    eventId: Schema.NonEmptyString,
    type: Schema.Literals([
      "customer.updated",
      "customer.subscription.created",
      "customer.subscription.updated",
      "customer.subscription.deleted",
    ]),
    apiVersion: Schema.Literal(stripeApiVersion),
    accountId: Schema.NonEmptyString,
    livemode: Schema.Boolean,
    stripeCustomerId: Schema.NonEmptyString,
  }),
}).check(
  Schema.makeFilter((input) =>
    input.resource === "customer"
      ? input.subscriptionId === null && input.webhookIdentities.type === "customer.updated"
      : input.subscriptionId !== null && input.webhookIdentities.type !== "customer.updated",
  ),
);

const checkoutCompletedInput = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("checkoutCompleted"),
  webhookIdentities: Schema.Struct({
    ...WebhookIdentitiesSchema.fields,
    type: Schema.Literal("checkout.session.completed"),
  }),
  checkoutSessionId: Schema.NonEmptyString,
  requestId: Schema.NonEmptyString,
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
const upgradeInput = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("upgrade"),
  webhookIdentities: Schema.Struct({
    eventId: Schema.NonEmptyString,
    type: UpgradeEventTypeSchema,
    apiVersion: Schema.Literal(stripeApiVersion),
    accountId: Schema.NonEmptyString,
    livemode: Schema.Boolean,
    stripeCustomerId: Schema.NonEmptyString,
    subscriptionId: Schema.NonEmptyString,
  }),
  requestKey: Schema.NullOr(Schema.NonEmptyString),
  invoiceId: Schema.NullOr(Schema.NonEmptyString),
  metadata: Schema.Record(Schema.String, Schema.String),
  lines: Schema.Array(
    Schema.Struct({
      subscriptionItemId: Schema.NonEmptyString,
      proration: Schema.Boolean,
      periodStartsAt: Schema.Int,
      periodEndsAt: Schema.Int,
    }),
  ),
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
  "invoice_payment.paid",
]);
const invoiceInput = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("invoice"),
  webhookIdentities: Schema.Struct({
    eventId: Schema.NonEmptyString,
    type: InvoiceEventTypeSchema,
    apiVersion: Schema.Literal(stripeApiVersion),
    accountId: Schema.NonEmptyString,
    livemode: Schema.Boolean,
    stripeCustomerId: Schema.NullOr(Schema.NonEmptyString),
  }),
  invoiceId: Schema.NonEmptyString,
  // Incomplete upgrade-shaped snapshots admit observation work, but cannot
  // authorize business reconciliation when a retained Synza upgrade applies.
  possibleUpgrade: Schema.optionalKey(
    Schema.Struct({
      subscriptionId: Schema.NonEmptyString,
      requestKey: Schema.NullOr(Schema.NonEmptyString),
      metadata: Schema.Record(Schema.String, Schema.String),
    }),
  ),
  // Deleted resources cannot be reconstructed with a later provider read.
  deletedInvoice: Schema.NullOr(
    Schema.Struct({
      number: Schema.NullOr(Schema.String),
      description: Schema.NullOr(Schema.String),
      hostedUrl: Schema.NullOr(Schema.String),
      createdAt: stripeSeconds,
      periodStartAt: stripeSeconds,
      periodEndAt: stripeSeconds,
      currency: Schema.NonEmptyString,
      total: Schema.Int,
      amountPaid: Schema.Int,
      amountRemaining: Schema.Int,
    }),
  ),
});

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Preserve original subscription-line periods, not the invoice's aggregation window.
const invoicePaidInput = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("invoicePaid"),
  webhookIdentities: Schema.Struct({
    ...WebhookIdentitiesSchema.fields,
    type: Schema.Literal("invoice.paid"),
  }),
  invoiceId: Schema.NonEmptyString,
  lines: Schema.Array(
    Schema.Struct({
      subscriptionItemId: Schema.NonEmptyString,
      periodStartsAt: stripeSeconds,
      periodEndsAt: stripeSeconds,
    }).check(Schema.makeFilter((line) => line.periodEndsAt > line.periodStartsAt)),
  ).check(Schema.isMinLength(1)),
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
const scheduleInput = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("schedule"),
  webhookIdentities: Schema.Struct({
    eventId: Schema.NonEmptyString,
    type: ScheduleEventTypeSchema,
    apiVersion: Schema.Literal(stripeApiVersion),
    accountId: Schema.NonEmptyString,
    livemode: Schema.Boolean,
    stripeCustomerId: Schema.NonEmptyString,
  }),
  requestKey: Schema.NullOr(Schema.NonEmptyString),
  schedule: Schema.Struct({
    scheduleId: Schema.NonEmptyString,
    subscriptionId: Schema.NullOr(Schema.NonEmptyString),
    releasedSubscriptionId: Schema.NullOr(Schema.NonEmptyString),
    status: Schema.Literals(["not_started", "active", "completed", "released", "canceled"]),
    endBehavior: Schema.Literals(["release", "cancel"]),
    canceledAt: Schema.NullOr(stripeSeconds),
    releasedAt: Schema.NullOr(stripeSeconds),
    completedAt: Schema.NullOr(stripeSeconds),
    metadata: scheduleMetadata,
    phases: Schema.Array(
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
    ),
  }),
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
