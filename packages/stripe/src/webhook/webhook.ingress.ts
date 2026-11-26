import type { BillingHttpHandler } from "#synza/http/billing.handler.ts";
import { Effect, Predicate, Schema, Struct } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import Stripe from "stripe";
import { stripeApiVersion } from "../internal/stripeRequest.ts";
import {
  operationMetadataKey,
  requestMetadataKey,
  versionMetadataKey,
} from "../checkout/purchase.storage.ts";
import { resourceId } from "../internal/stripeResource.ts";
import { receiveWebhookEvent } from "./receiveEvent.ts";
import {
  ScheduleEventTypeSchema,
  InvoiceEventTypeSchema,
  UpgradeEventTypeSchema,
  PaymentMethodEventTypeSchema,
  WebhookProcessingInputSchema,
} from "./processing.schema.ts";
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
  status: Schema.Literals(["not_started", "active", "completed", "released", "canceled"]),
  end_behavior: Schema.Literals(["release", "cancel"]),
  canceled_at: Schema.NullOr(Schema.Finite),
  released_at: Schema.NullOr(Schema.Finite),
  completed_at: Schema.NullOr(Schema.Finite),
  metadata: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
  phases: Schema.Array(
    Schema.Struct({
      start_date: Schema.Finite,
      end_date: Schema.Finite,
      items: Schema.Array(
        Schema.Struct({
          price: resourceIdentity,
          quantity: Schema.NullOr(Schema.Int),
        }),
      ),
      metadata: Schema.NullOr(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
});
const scheduleMetadata = (metadata: Readonly<Record<string, string>> | null) => ({
  operationId: metadata?.[operationMetadataKey] ?? null,
  planVersionId: metadata?.[versionMetadataKey] ?? null,
  requestId: metadata?.[requestMetadataKey] ?? null,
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
  ...observedInvoiceSnapshot.fields,
  status: Schema.Literal("draft"),
  number: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  hosted_invoice_url: Schema.NullOr(Schema.String),
  created: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  period_start: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  period_end: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  currency: Schema.NonEmptyString,
  total: Schema.Int,
  amount_paid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  amount_remaining: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
const invoicePaymentSnapshot = Schema.Struct({
  id: Schema.NonEmptyString,
  object: Schema.Literal("invoice_payment"),
  invoice: resourceIdentity,
  livemode: Schema.Boolean,
  status: Schema.Literal("paid"),
});
const renewalInvoiceKind = Schema.Struct({
  parent: Schema.Struct({
    type: Schema.Literal("subscription_details"),
    subscription_details: Schema.Struct({ metadata: Schema.Record(Schema.String, Schema.Unknown) }),
  }),
});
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
  lines: Schema.Struct({
    object: Schema.Literal("list"),
    has_more: Schema.Literal(false),
    data: Schema.Array(
      Schema.Struct({
        quantity: Schema.Literal(1),
        parent: Schema.Struct({
          type: Schema.Literal("subscription_item_details"),
          subscription_item_details: Schema.Struct({
            subscription: Schema.NonEmptyString,
            subscription_item: Schema.NonEmptyString,
            proration: Schema.Boolean,
          }),
        }),
        period: Schema.Struct({ start: Schema.Int, end: Schema.Int }),
      }),
    ),
  }),
});
const upgradeInvoiceKind = Schema.Struct({
  object: Schema.Literal("invoice"),
  billing_reason: Schema.Literal("subscription_update"),
});
const upgradeInvoiceIdentity = upgradeInvoiceSnapshot.mapFields(Struct.omit(["lines"]));
const pendingUpdateSnapshot = Schema.Struct({
  ...subscriptionSnapshot.fields,
  metadata: Schema.Record(Schema.String, Schema.String),
  latest_invoice: Schema.NullOr(resourceIdentity),
});
const upgradeMetadata = (metadata: Readonly<Record<string, string>>) =>
  Object.fromEntries(
    Object.entries(metadata).filter(([key]) =>
      [
        "synza_operation_id",
        "synza_plan_version_id",
        "synza_request_id",
        "synza_transition_step",
      ].includes(key),
    ),
  );

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Internal only. Setup owns lifecycle admission and the trusted destination.
// No provider requests run here. Acknowledgment confirms receipt, not settlement.
// Lifecycle work verifies current state for the original operation; it is not
// historical replay. Invoice lines retain history that current reads cannot recover.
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
    const decoded = yield* Effect.gen(function* () {
      if (paymentMethodEvent) {
        const method = yield* Schema.decodeUnknownEffect(paymentMethodSnapshot)(event.data.object);
        if (method.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        return yield* Schema.decodeEffect(WebhookProcessingInputSchema)({
          version: 1,
          kind: "paymentMethod",
          paymentMethodId: method.id,
          detached: event.type === "payment_method.detached",
          webhookIdentities: {
            eventId: event.id,
            type: event.type,
            apiVersion: event.api_version,
            ...destination,
            stripeCustomerId: resourceId(method.customer) ?? null,
          },
        });
      }
      if (customerDefaultEvent) {
        const customer = yield* Schema.decodeUnknownEffect(customerDefaultSnapshot)(
          event.data.object,
        );
        if (customer.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        return yield* Schema.decodeEffect(WebhookProcessingInputSchema)({
          version: 1,
          kind: "paymentDefault",
          resource: "customer",
          subscriptionId: null,
          webhookIdentities: {
            eventId: event.id,
            type: event.type,
            apiVersion: event.api_version,
            ...destination,
            stripeCustomerId: customer.id,
          },
        });
      }
      if (upgradeInvoice && Schema.is(upgradeInvoiceSnapshot)(event.data.object)) {
        const invoice = yield* Schema.decodeEffect(upgradeInvoiceSnapshot)(event.data.object);
        if (invoice.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        const parent = invoice.parent.subscription_details;
        if (
          invoice.lines.data.some(
            (line) =>
              line.parent.subscription_item_details.subscription !==
              resourceId(parent.subscription),
          )
        )
          return yield* Effect.fail("invalid");
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          version: 1,
          kind: "upgrade",
          webhookIdentities: {
            eventId: event.id,
            type: event.type,
            apiVersion: event.api_version,
            ...destination,
            stripeCustomerId: resourceId(invoice.customer),
            subscriptionId: resourceId(parent.subscription),
          },
          requestKey: event.request?.idempotency_key ?? null,
          invoiceId: invoice.id,
          metadata: upgradeMetadata(parent.metadata ?? {}),
          lines: invoice.lines.data.map((line) => ({
            subscriptionItemId: line.parent.subscription_item_details.subscription_item,
            proration: line.parent.subscription_item_details.proration,
            periodStartsAt: line.period.start,
            periodEndsAt: line.period.end,
          })),
        });
      }
      if (pendingEvent) {
        const subscription = yield* Schema.decodeUnknownEffect(pendingUpdateSnapshot)(
          event.data.object,
        );
        if (subscription.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          version: 1,
          kind: "upgrade",
          webhookIdentities: {
            eventId: event.id,
            type: event.type,
            apiVersion: event.api_version,
            ...destination,
            stripeCustomerId: resourceId(subscription.customer),
            subscriptionId: subscription.id,
          },
          requestKey: event.request?.idempotency_key ?? null,
          invoiceId: resourceId(subscription.latest_invoice) ?? null,
          metadata: upgradeMetadata(subscription.metadata),
          lines: [],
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
          version: 1,
          kind: "checkoutCompleted",
          checkoutSessionId: session.id,
          requestId: session.metadata[requestMetadataKey],
          webhookIdentities: {
            eventId: event.id,
            type: event.type,
            apiVersion: event.api_version,
            ...destination,
            stripeCustomerId: resourceId(session.customer),
            subscriptionId: resourceId(session.subscription),
            operationId: session.metadata[operationMetadataKey],
            planVersionId: session.metadata[versionMetadataKey],
          },
        });
      }
      if (scheduleEvent) {
        const schedule = yield* Schema.decodeUnknownEffect(scheduleSnapshot)(event.data.object);
        if (schedule.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          version: 1,
          kind: "schedule",
          webhookIdentities: {
            eventId: event.id,
            type: event.type,
            apiVersion: event.api_version,
            ...destination,
            stripeCustomerId: resourceId(schedule.customer),
          },
          requestKey: event.request?.idempotency_key ?? null,
          schedule: {
            scheduleId: schedule.id,
            subscriptionId: resourceId(schedule.subscription) ?? null,
            releasedSubscriptionId: resourceId(schedule.released_subscription) ?? null,
            status: schedule.status,
            endBehavior: schedule.end_behavior,
            canceledAt: schedule.canceled_at,
            releasedAt: schedule.released_at,
            completedAt: schedule.completed_at,
            metadata: scheduleMetadata(schedule.metadata),
            phases: schedule.phases.map((phase) => ({
              startsAt: phase.start_date,
              endsAt: phase.end_date,
              items: phase.items.map((item) => ({
                priceId: resourceId(item.price),
                quantity: item.quantity,
              })),
              metadata: scheduleMetadata(phase.metadata),
            })),
          },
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
            version: 1,
            kind: "paymentDefault",
            resource: "subscription",
            subscriptionId: subscription.id,
            webhookIdentities: {
              eventId: event.id,
              type: event.type,
              apiVersion: event.api_version,
              ...destination,
              stripeCustomerId: resourceId(subscription.customer),
            },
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
          version: 1,
          kind: "lifecycle",
          ...(hasDefault ? { observePaymentDefault: true } : {}),
          webhookIdentities: {
            eventId: event.id,
            type: event.type,
            apiVersion: event.api_version,
            ...destination,
            subscriptionId: subscription.id,
            stripeCustomerId: resourceId(subscription.customer),
            operationId: subscription.metadata[operationMetadataKey],
            planVersionId: subscription.metadata[versionMetadataKey],
          },
        });
      }
      if (invoiceEvent && !renewalInvoice) {
        if (event.type === "invoice_payment.paid") {
          const payment = yield* Schema.decodeUnknownEffect(invoicePaymentSnapshot)(
            event.data.object,
          );
          if (payment.livemode !== destination.livemode) return yield* Effect.fail("invalid");
          return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
            version: 1,
            kind: "invoice",
            webhookIdentities: {
              eventId: event.id,
              type: event.type,
              apiVersion: event.api_version,
              ...destination,
              stripeCustomerId: null,
            },
            invoiceId: resourceId(payment.invoice),
            deletedInvoice: null,
          });
        }
        const invoice = yield* Schema.decodeUnknownEffect(observedInvoiceSnapshot)(
          event.data.object,
        );
        if (invoice.livemode !== destination.livemode) return yield* Effect.fail("invalid");
        // An upgrade-shaped fallback must retain its correlation. Malformed
        // parent identity is not permission to discard possible business work.
        const partialUpgrade = upgradeInvoice
          ? yield* Schema.decodeUnknownEffect(upgradeInvoiceIdentity)(event.data.object)
          : undefined;
        const deleted =
          event.type === "invoice.deleted"
            ? yield* Schema.decodeUnknownEffect(deletedInvoiceSnapshot)(event.data.object)
            : undefined;
        return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
          version: 1,
          kind: "invoice",
          webhookIdentities: {
            eventId: event.id,
            type: event.type,
            apiVersion: event.api_version,
            ...destination,
            stripeCustomerId: resourceId(invoice.customer),
          },
          invoiceId: invoice.id,
          ...(partialUpgrade
            ? {
                possibleUpgrade: {
                  subscriptionId: resourceId(
                    partialUpgrade.parent.subscription_details.subscription,
                  ),
                  requestKey: event.request?.idempotency_key ?? null,
                  metadata: upgradeMetadata(
                    partialUpgrade.parent.subscription_details.metadata ?? {},
                  ),
                },
              }
            : {}),
          deletedInvoice: deleted
            ? {
                number: deleted.number,
                description: deleted.description,
                hostedUrl: deleted.hosted_invoice_url,
                createdAt: deleted.created,
                periodStartAt: deleted.period_start,
                periodEndAt: deleted.period_end,
                currency: deleted.currency,
                total: deleted.total,
                amountPaid: deleted.amount_paid,
                amountRemaining: deleted.amount_remaining,
              }
            : null,
        });
      }
      const invoice = yield* Schema.decodeUnknownEffect(invoiceSnapshot)(event.data.object);
      if (invoice.livemode !== destination.livemode) return yield* Effect.fail("invalid");
      const parent = invoice.parent.subscription_details;
      const subscriptionId = resourceId(parent.subscription);
      const lineIds = new Set<string>();
      const lines: Array<{
        subscriptionItemId: string;
        periodStartsAt: number;
        periodEndsAt: number;
      }> = [];
      for (const line of invoice.lines.data) {
        if (lineIds.has(line.id)) return yield* Effect.fail("invalid");
        lineIds.add(line.id);
        if (line.parent.type === "invoice_item_details") continue;
        const details = line.parent.subscription_item_details;
        if (details.subscription !== subscriptionId) return yield* Effect.fail("invalid");
        lines.push({
          subscriptionItemId: details.subscription_item,
          periodStartsAt: line.period.start,
          periodEndsAt: line.period.end,
        });
      }
      return yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema)({
        version: 1,
        kind: "invoicePaid",
        webhookIdentities: {
          eventId: event.id,
          type: event.type,
          apiVersion: event.api_version,
          ...destination,
          subscriptionId,
          stripeCustomerId: resourceId(invoice.customer),
          operationId: parent.metadata[operationMetadataKey],
          planVersionId: parent.metadata[versionMetadataKey],
        },
        invoiceId: invoice.id,
        lines,
      });
    }).pipe(Effect.result);
    if (decoded._tag === "Failure") return new Response(null, { status: 400 });
    const receipt = yield* receiveWebhookEvent(options, decoded.success).pipe(Effect.result);
    return new Response(null, { status: receipt._tag === "Success" ? 200 : 500 });
  });
}
