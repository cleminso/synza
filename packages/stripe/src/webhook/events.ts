/* Verify Stripe deliveries and route supported events. */
import { Data, Effect, Redacted, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import Stripe from "stripe";

import { invoiceObservations } from "#invoice/observation.ts";
import type { InvoiceTables } from "#invoice/observation.ts";
import { apiVersion } from "#setup/protocol.ts";
import type { DirectTables } from "#subscription/direct.ts";
import { subscriptionEvents } from "#subscription/events.ts";

import { processWebhook } from "./processing.ts";

export function webhooks<A, E, F>(
  db: JazzDb,
  tables: DirectTables & InvoiceTables,
  client: Stripe,
  config: { readonly secret: string; readonly livemode: boolean; readonly account: string },
  purchases: {
    readonly event: (
      kind: "payment_intent" | "checkout.session",
      id: string,
    ) => Effect.Effect<A, E>;
    readonly complete: (tx: JazzTransaction, evidence: A) => Effect.Effect<unknown, F>;
  },
) {
  const { invoiceEvent, displayInvoice } = invoiceObservations(db, tables);
  const { startEvent } = subscriptionEvents(db, tables, client, displayInvoice);

  // @lat: [[webhookProcessing#Delivery verification]]
  const handleWebhook = Effect.fnUntraced(function* (body: string, signature: string) {
    const event = yield* verifyDelivery(body, signature);
    return yield* dispatchEvent(event);
  });

  const verifyDelivery = Effect.fnUntraced(function* (body: string, signature: string) {
    const verifier = client.webhooks.signature;
    if (!verifier) return yield* Effect.die(new Error("Missing Stripe signature verifier"));
    const verified = yield* Effect.tryPromise({
      try: () => verifier.verifyHeaderAsync(body, signature, config.secret),
      catch: (error) => {
        if (error instanceof Stripe.errors.StripeSignatureVerificationError)
          return new InvalidWebhookSignature();
        throw error;
      },
    });
    if (!verified) return yield* new InvalidWebhookSignature();
    const event = yield* decodeEvent(body).pipe(
      Effect.mapError(
        (cause) =>
          new InvalidDelivery({ reason: { _tag: "EventShape", cause: Redacted.make(cause) } }),
      ),
    );
    const eventId = event.id;
    for (const [field, matches] of Object.entries({
      livemode: event.livemode === config.livemode,
      account: (event.account ?? config.account) === config.account,
      context: (event.context ?? config.account) === config.account,
    }))
      if (!matches)
        return yield* new InvalidDelivery({ reason: { _tag: "Destination", eventId, field } });

    return event;
  });

  // @lat: [[webhook#Supported events]]
  const dispatchEvent = Effect.fnUntraced(function* (event: typeof Delivery.Type) {
    const eventId = event.id;
    const route = responsibility(event.type);
    if (route.operation === "ignore") return;
    if (route.operation === "unhandled")
      return yield* new UnhandledWebhook({ eventId, domain: route.domain });
    const resource = yield* decodeResource(event.data.object).pipe(
      Effect.mapError(
        (cause) =>
          new InvalidDelivery({
            reason: { _tag: "ResourceShape", eventId, cause: Redacted.make(cause) },
          }),
      ),
    );
    if (resource.object !== route.kind)
      return yield* new InvalidDelivery({
        reason: { _tag: "ResourceKind", eventId, expected: route.kind },
      });
    if (route.operation === "lifecycle")
      return yield* new UnhandledWebhook({ eventId, domain: route.kind });
    if (route.operation === "invoice")
      return yield* invoiceEvent(event, { object: route.kind, id: resource.id });
    if (route.operation === "start")
      return yield* startEvent(event, { object: route.kind, id: resource.id });
    const { kind } = route;
    if (kind === "checkout.session" && resource.mode !== "payment") {
      if (resource.mode === "subscription" && event.type === "checkout.session.completed")
        return yield* startEvent(event, { object: kind, id: resource.id });
      if (resource.mode === "subscription")
        return yield* new UnhandledWebhook({ eventId, domain: "subscription" });
      return yield* new InvalidDelivery({ reason: { _tag: "CheckoutMode", eventId } });
    }
    return yield* processWebhook(
      db,
      tables,
      event,
      { object: kind, id: resource.id },
      () => purchases.event(kind, resource.id),
      purchases.complete,
    ).pipe(Effect.asVoid);
  });

  return { handleWebhook };
}

// @lat: [[webhook#Supported events]]
function responsibility(type: string) {
  switch (type) {
    case "payment_intent.succeeded":
    case "payment_intent.payment_failed":
    case "payment_intent.canceled":
      return { kind: "payment_intent", operation: "purchase" } as const;
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
      return { kind: "checkout.session", operation: "purchase" } as const;
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return { kind: "subscription", operation: "start" } as const;
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
    case "customer.subscription.pending_update_applied":
    case "customer.subscription.pending_update_expired":
      return { kind: "subscription", operation: "lifecycle" } as const;
    case "invoice.created":
    case "invoice.updated":
    case "invoice.finalized":
    case "invoice.deleted":
      return { kind: "invoice", operation: "invoice" } as const;
    case "invoice.paid":
    case "invoice.payment_failed":
    case "invoice.voided":
    case "invoice.marked_uncollectible":
    case "invoice.payment_action_required":
    case "invoice.finalization_failed":
      return { kind: "invoice", operation: "start" } as const;
    case "payment_method.attached":
    case "payment_method.updated":
    case "payment_method.automatically_updated":
    case "payment_method.detached":
      return { operation: "unhandled", domain: "payment method" } as const;
    case "subscription_schedule.updated":
    case "subscription_schedule.released":
    case "subscription_schedule.completed":
    case "subscription_schedule.canceled":
    case "subscription_schedule.aborted":
      return { operation: "unhandled", domain: "subscription schedule" } as const;
    default:
      return { operation: "ignore" } as const;
  }
}

const identifier = Schema.NonEmptyString.check(Schema.isTrimmed());
const Delivery = Schema.fromJsonString(
  Schema.Struct({
    object: Schema.Literal("event"),
    id: identifier,
    type: identifier,
    account: Schema.optionalKey(Schema.NullOr(Schema.String)),
    context: Schema.optionalKey(Schema.NullOr(Schema.String)),
    api_version: Schema.Literal(apiVersion),
    livemode: Schema.Boolean,
    data: Schema.Struct({ object: Schema.Unknown }),
  }),
);
const decodeEvent = Schema.decodeUnknownEffect(Delivery);

const decodeResource = Schema.decodeUnknownEffect(
  Schema.Struct({
    object: Schema.String,
    id: identifier,
    mode: Schema.optionalKey(Schema.String),
  }),
);

class InvalidWebhookSignature extends Data.TaggedError("InvalidWebhookSignature") {}
class InvalidDelivery extends Data.TaggedError("InvalidWebhookPayload")<{
  reason:
    | { readonly _tag: "EventShape"; readonly cause: Redacted.Redacted<Schema.SchemaError> }
    | { readonly _tag: "Destination"; readonly eventId: string; readonly field: string }
    | {
        readonly _tag: "ResourceShape";
        readonly eventId: string;
        readonly cause: Redacted.Redacted<Schema.SchemaError>;
      }
    | { readonly _tag: "ResourceKind"; readonly eventId: string; readonly expected: string }
    | { readonly _tag: "CheckoutMode"; readonly eventId: string };
}> {}
class UnhandledWebhook extends Data.TaggedError("UnhandledWebhook")<{
  eventId: string;
  domain: string;
}> {}
