import { Effect, Predicate, Schema } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";

import type { BillingHttpHandler } from "synza/http";

import {
  operationMetadataKey,
  requestMetadataKey,
  versionMetadataKey,
} from "#checkout/purchase.storage.ts";
import { stripeApiVersion } from "#internal/stripeRequest.ts";
import { resourceId } from "#internal/stripeResource.ts";

import {
  ScheduleEventTypeSchema,
  InvoiceEventTypeSchema,
  UpgradeEventTypeSchema,
  PaymentMethodEventTypeSchema,
  WebhookProcessingInputSchema,
} from "./processing.schema.ts";
import { hasProcessedWebhookReceipt, receiveWebhookEvent } from "./receiveEvent.ts";
import type { WebhookTables } from "./webhook.storage.ts";

const resourceIdentity = Schema.Union([
  Schema.NonEmptyString,
  Schema.Struct({ id: Schema.NonEmptyString }),
]);
const eventSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("event"),
  type: Schema.NonEmptyString,
  api_version: Schema.Literal(stripeApiVersion),
  livemode: Schema.Boolean,
  account: Schema.optional(Schema.NonEmptyString),
  context: Schema.optional(Schema.NonEmptyString),
  request: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        idempotency_key: Schema.NullOr(Schema.NonEmptyString),
      }),
    ),
  ),
  data: Schema.Struct({ object: Schema.Unknown }),
});
const operationMetadata = Schema.Struct({
  [operationMetadataKey]: Schema.NonEmptyString,
  [versionMetadataKey]: Schema.NonEmptyString,
});
const subscriptionSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("subscription"),
  customer: resourceIdentity,
  livemode: Schema.Boolean,
  metadata: operationMetadata,
});
const subscriptionDefaultSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("subscription"),
  customer: resourceIdentity,
  livemode: Schema.Boolean,
  default_payment_method: Schema.NullOr(resourceIdentity),
});
const customerDefaultSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("customer"),
  livemode: Schema.Boolean,
  invoice_settings: Schema.Struct({
    default_payment_method: Schema.NullOr(resourceIdentity),
  }),
});
const paymentMethodSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("payment_method"),
  customer: Schema.NullOr(resourceIdentity),
  livemode: Schema.Boolean,
  type: Schema.NonEmptyString,
});
const checkoutSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("checkout.session"),
  mode: Schema.Literal("subscription"),
  status: Schema.Literal("complete"),
  customer: resourceIdentity,
  subscription: resourceIdentity,
  livemode: Schema.Boolean,
  client_reference_id: Schema.NonEmptyString,
  metadata: Schema.Struct({
    ...operationMetadata.fields,
    [requestMetadataKey]: Schema.NonEmptyString,
  }),
});
const scheduleSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("subscription_schedule"),
  customer: resourceIdentity,
  livemode: Schema.Boolean,
  subscription: Schema.NullOr(resourceIdentity),
  released_subscription: Schema.NullOr(resourceIdentity),
  metadata: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
});
const invoiceSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("invoice"),
  customer: resourceIdentity,
  livemode: Schema.Boolean,
  status: Schema.Literal("paid"),
  parent: Schema.Struct({
    type: Schema.Literal("subscription_details"),
    subscription_details: Schema.Struct({
      subscription: resourceIdentity,
      metadata: operationMetadata,
    }),
  }),
  lines: Schema.Struct({
    object: Schema.Literal("list"),
    has_more: Schema.Literal(false),
    data: Schema.Array(
      Schema.Struct({
        id: Schema.NonEmptyString,
        object: Schema.Literal("line_item"),
        parent: Schema.Union([
          Schema.Struct({
            type: Schema.Literal("subscription_item_details"),
            subscription_item_details: Schema.Struct({
              subscription: Schema.NonEmptyString,
              subscription_item: Schema.NonEmptyString,
            }),
          }),
          Schema.Struct({ type: Schema.Literal("invoice_item_details") }),
        ]),
        period: Schema.Struct({ start: Schema.Finite, end: Schema.Finite }),
      }),
    ),
  }),
});
const observedInvoiceSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("invoice"),
  customer: resourceIdentity,
  livemode: Schema.Boolean,
});
const deletedInvoiceSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("invoice"),
  customer: resourceIdentity,
  livemode: Schema.optionalKey(Schema.Boolean),
  status: Schema.Literal("draft"),
});
const renewalInvoiceKind = Schema.Struct({
  parent: Schema.Struct({
    type: Schema.Literal("subscription_details"),
    subscription_details: Schema.Struct({ metadata: Schema.Record(Schema.String, Schema.Unknown) }),
  }),
});
const servicePeriod = Schema.Struct({
  start: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  end: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}).check(Schema.makeFilter((period) => period.end > period.start));
const upgradeInvoiceSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("invoice"),
  customer: resourceIdentity,
  livemode: Schema.Boolean,
  billing_reason: Schema.Literal("subscription_update"),
  parent: Schema.Struct({
    type: Schema.Literal("subscription_details"),
    subscription_details: Schema.Struct({
      subscription: resourceIdentity,
      metadata: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
    }),
  }),
});
const upgradeInvoiceKind = Schema.Struct({
  object: Schema.Literal("invoice"),
  billing_reason: Schema.Literal("subscription_update"),
});
const pendingUpdateSnapshot = Schema.Struct({
  ...subscriptionSnapshot.fields,
  metadata: Schema.Record(Schema.String, Schema.String),
  latest_invoice: Schema.NullOr(resourceIdentity),
});
const correlationMetadata = (metadata: Readonly<Record<string, string>> | null) => ({
  operationId: metadata?.[operationMetadataKey] ?? null,
  planVersionId: metadata?.[versionMetadataKey] ?? null,
  metadataRequestId: metadata?.[requestMetadataKey] ?? null,
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Internal only. Setup owns lifecycle admission and the trusted destination.
// No provider requests run here. Acknowledgment confirms receipt, not settlement.
// Lifecycle work verifies current state for the original operation; it is not
// historical replay. Renewal periods come from the identified original paid invoice.
export function makeStripeWebhookIngress(options: {
  readonly db: JazzDb;
  readonly tables: WebhookTables;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
  readonly signingSecret: string;
  readonly destination: { readonly accountId: string; readonly livemode: boolean };
}): BillingHttpHandler<never> {
  const stripe = new Stripe(options.apiKey, options.stripeConfig);
  return Effect.fnUntraced(function* (request: Request) {
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const verified = yield* Effect.tryPromise({
      try: async () => {
        const signature = request.headers.get("stripe-signature");
        if (!signature || request.bodyUsed) throw new Error("Invalid webhook request.");
        // Pass the exact unread bytes to the installed SDK; never parse and re-encode.
        const raw = new Uint8Array(await request.arrayBuffer());
        return stripe.webhooks.constructEventAsync(raw, signature, options.signingSecret);
      },
      catch: () => "invalid" as const,
    }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(eventSnapshot)), Effect.result);
    if (verified._tag === "Failure") return new Response(null, { status: 400 });
    const event = verified.success;
    const { destination } = options;
    // Account-scoped events omit account. The signing secret and startup account
    // bind those deliveries; explicit Connect/context identities must also match.
    if (
      event.livemode !== destination.livemode ||
      (event.account !== undefined && event.account !== destination.accountId) ||
      (event.context !== undefined && event.context !== destination.accountId)
    )
      return new Response(null, { status: 400 });
    const subscriptionEvent =
      event.type === "customer.subscription.created" ||
      event.type === "customer.subscription.updated" ||
      event.type === "customer.subscription.deleted";
    const paymentMethodEvent = Schema.is(PaymentMethodEventTypeSchema)(event.type);
    const customerDefaultEvent = event.type === "customer.updated";
    const scheduleEvent = Schema.is(ScheduleEventTypeSchema)(event.type);
    const checkoutEvent = event.type === "checkout.session.completed";
    const upgradeEvent = Schema.is(UpgradeEventTypeSchema)(event.type);
    const invoiceEvent = Schema.is(InvoiceEventTypeSchema)(event.type);
    const renewalInvoice =
      event.type === "invoice.paid" &&
      !Schema.is(upgradeInvoiceKind)(event.data.object) &&
      Schema.is(renewalInvoiceKind)(event.data.object) &&
      (operationMetadataKey in event.data.object.parent.subscription_details.metadata ||
        versionMetadataKey in event.data.object.parent.subscription_details.metadata);
    const upgradeInvoice = upgradeEvent && Schema.is(upgradeInvoiceKind)(event.data.object);
    const pendingEvent =
      event.type === "customer.subscription.pending_update_applied" ||
      event.type === "customer.subscription.pending_update_expired";
    if (
      event.type !== "invoice.paid" &&
      !subscriptionEvent &&
      !scheduleEvent &&
      !checkoutEvent &&
      !upgradeInvoice &&
      !pendingEvent &&
      !paymentMethodEvent &&
      !customerDefaultEvent &&
      !invoiceEvent
    )
      return new Response(null, { status: 422 });
    const identity = {
      eventId: event.id,
      type: event.type,
      apiVersion: event.api_version,
      ...destination,
    };
    const completed = yield* hasProcessedWebhookReceipt(options, identity).pipe(Effect.result);
    if (completed._tag === "Failure") return new Response(null, { status: 500 });
    if (completed.success) return new Response(null, { status: 200 });
    const decoded = yield* Effect.gen(function* () {
      if (paymentMethodEvent) {
        const method = yield* Schema.decodeUnknownEffect(paymentMethodSnapshot)(event.data.object);
        if (method.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          ...identity,
          kind: "paymentMethod",
          paymentMethodId: method.id,
          stripeCustomerId: resourceId(method.customer) ?? null,
        });
      }
      if (customerDefaultEvent) {
        const customer = yield* Schema.decodeUnknownEffect(customerDefaultSnapshot)(
          event.data.object,
        );
        if (customer.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          ...identity,
          kind: "paymentDefault",
          subscriptionId: null,
          stripeCustomerId: customer.id,
        });
      }
      if (upgradeInvoice) {
        const invoice = yield* Schema.decodeUnknownEffect(upgradeInvoiceSnapshot)(
          event.data.object,
        );
        if (invoice.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        const parent = invoice.parent.subscription_details;
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          ...identity,
          kind: "upgrade",
          stripeCustomerId: resourceId(invoice.customer),
          subscriptionId: resourceId(parent.subscription),
          requestKey: event.request?.idempotency_key ?? null,
          invoiceId: invoice.id,
          ...correlationMetadata(parent.metadata),
        });
      }
      if (pendingEvent) {
        const subscription = yield* Schema.decodeUnknownEffect(pendingUpdateSnapshot)(
          event.data.object,
        );
        if (subscription.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          ...identity,
          kind: "upgrade",
          stripeCustomerId: resourceId(subscription.customer),
          subscriptionId: subscription.id,
          requestKey: event.request?.idempotency_key ?? null,
          invoiceId: resourceId(subscription.latest_invoice) ?? null,
          ...correlationMetadata(subscription.metadata),
        });
      }
      if (checkoutEvent) {
        const session = yield* Schema.decodeUnknownEffect(checkoutSnapshot)(event.data.object);
        if (
          session.livemode !== destination.livemode ||
          session.client_reference_id !== session.metadata[operationMetadataKey]
        )
          return yield* Effect.fail("invalid");
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          ...identity,
          kind: "checkoutCompleted",
          checkoutSessionId: session.id,
          metadataRequestId: session.metadata[requestMetadataKey],
          stripeCustomerId: resourceId(session.customer),
          subscriptionId: resourceId(session.subscription),
          operationId: session.metadata[operationMetadataKey],
          planVersionId: session.metadata[versionMetadataKey],
        });
      }
      if (scheduleEvent) {
        const schedule = yield* Schema.decodeUnknownEffect(scheduleSnapshot)(event.data.object);
        if (schedule.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          ...identity,
          kind: "schedule",
          stripeCustomerId: resourceId(schedule.customer),
          requestKey: event.request?.idempotency_key ?? null,
          scheduleId: schedule.id,
          subscriptionId: resourceId(schedule.subscription) ?? null,
          releasedSubscriptionId: resourceId(schedule.released_subscription) ?? null,
          ...correlationMetadata(schedule.metadata),
        });
      }
      if (subscriptionEvent) {
        const hasDefault = Schema.is(subscriptionDefaultSnapshot)(event.data.object);
        if (!hasDefault && Predicate.hasProperty(event.data.object, "default_payment_method"))
          return yield* Effect.fail("invalid");
        if (hasDefault && !Schema.is(subscriptionSnapshot)(event.data.object)) {
          const subscription = yield* Schema.decodeEffect(subscriptionDefaultSnapshot)(
            event.data.object,
          );
          if (subscription.livemode !== destination.livemode) return yield* Effect.fail("invalid");
          return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
            ...identity,
            kind: "paymentDefault",
            subscriptionId: subscription.id,
            stripeCustomerId: resourceId(subscription.customer),
          });
        }
        const subscription = yield* Schema.decodeUnknownEffect(subscriptionSnapshot)(
          event.data.object,
        );
        if (subscription.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        // @lat: [[stripe#Operation identity and correlation]]
        // Phase metadata identifies the captured target. Never substitute the
        // newest operation sharing this Subscription ID during ingress.
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          ...identity,
          kind: "lifecycle",
          ...(hasDefault ? { observePaymentDefault: true } : {}),
          subscriptionId: subscription.id,
          stripeCustomerId: resourceId(subscription.customer),
          operationId: subscription.metadata[operationMetadataKey],
          planVersionId: subscription.metadata[versionMetadataKey],
        });
      }
      if (invoiceEvent && !renewalInvoice) {
        const invoice =
          event.type === "invoice.deleted"
            ? yield* Schema.decodeUnknownEffect(deletedInvoiceSnapshot)(event.data.object)
            : yield* Schema.decodeUnknownEffect(observedInvoiceSnapshot)(event.data.object);
        if (invoice.livemode !== undefined && invoice.livemode !== destination.livemode)
          return yield* Effect.fail("invalid");
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          ...identity,
          kind: "invoice",
          stripeCustomerId: resourceId(invoice.customer),
          invoiceId: invoice.id,
          subscriptionId: null,
          requestKey: null,
          ...correlationMetadata(null),
        });
      }
      const invoice = yield* Schema.decodeUnknownEffect(invoiceSnapshot)(event.data.object);
      if (invoice.livemode !== destination.livemode) return yield* Effect.fail("invalid");
      const parent = invoice.parent.subscription_details;
      const subscriptionId = resourceId(parent.subscription);
      const lineIds = new Set<string>();
      let hasSubscriptionLine = false;
      for (const line of invoice.lines.data) {
        if (lineIds.has(line.id)) return yield* Effect.fail("invalid");
        lineIds.add(line.id);
        if (line.parent.type === "invoice_item_details") continue;
        const details = line.parent.subscription_item_details;
        if (details.subscription !== subscriptionId || !Schema.is(servicePeriod)(line.period))
          return yield* Effect.fail("invalid");
        hasSubscriptionLine = true;
      }
      if (!hasSubscriptionLine) return yield* Effect.fail("invalid");
      return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
        ...identity,
        kind: "invoicePaid",
        subscriptionId,
        stripeCustomerId: resourceId(invoice.customer),
        operationId: parent.metadata[operationMetadataKey],
        planVersionId: parent.metadata[versionMetadataKey],
        invoiceId: invoice.id,
      });
    }).pipe(Effect.result);
    if (decoded._tag === "Failure") return new Response(null, { status: 400 });
    const receipt = yield* receiveWebhookEvent(options, decoded.success).pipe(Effect.result);
    return new Response(null, { status: receipt._tag === "Success" ? 200 : 500 });
  });
}
