/* Verify Stripe deliveries and route supported events. */
import { Data, Effect, Redacted, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import Stripe from "stripe";

import { apiVersion } from "#setup/protocol.ts";

import { processWebhook } from "./processing.ts";
import type { WebhookTables } from "./processing.ts";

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

const identifier = Schema.NonEmptyString.check(Schema.isTrimmed());
const decodeEvent = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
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
  ),
);

const decodeResource = Schema.decodeUnknownEffect(
  Schema.Struct({
    object: Schema.String,
    id: identifier,
    mode: Schema.optionalKey(Schema.String),
  }),
);

// @lat: [[webhookProcessing#Delivery verification]]
export const handleWebhook = Effect.fnUntraced(function* <A, E, F>(
  db: JazzDb,
  tables: WebhookTables,
  client: Stripe,
  config: { readonly secret: string; readonly livemode: boolean; readonly account: string },
  body: string,
  signature: string,
  purchases: {
    readonly event: (
      kind: "payment_intent" | "checkout.session",
      id: string,
    ) => Effect.Effect<A, E>;
    readonly complete: (tx: JazzTransaction, evidence: A) => Effect.Effect<unknown, F>;
  },
) {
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

  const kind = responsibility(event.type);
  if (kind === "unsupported") return;
  if (kind !== "payment_intent" && kind !== "checkout.session")
    return yield* new UnhandledWebhook({ eventId, domain: kind });
  const resource = yield* decodeResource(event.data.object).pipe(
    Effect.mapError(
      (cause) =>
        new InvalidDelivery({
          reason: { _tag: "ResourceShape", eventId, cause: Redacted.make(cause) },
        }),
    ),
  );
  if (resource.object !== kind)
    return yield* new InvalidDelivery({
      reason: { _tag: "ResourceKind", eventId, expected: kind },
    });
  if (kind === "checkout.session" && resource.mode !== "payment") {
    if (resource.mode === "subscription")
      return yield* new UnhandledWebhook({ eventId, domain: "subscription" });
    return yield* new InvalidDelivery({ reason: { _tag: "CheckoutMode", eventId } });
  }
  return yield* processWebhook(
    db,
    tables,
    event,
    { object: kind, id: resource.id },
    purchases.event(kind, resource.id),
    purchases.complete,
  );
});

// @lat: [[webhook#Supported events]]
function responsibility(type: string) {
  switch (type) {
    case "payment_intent.succeeded":
    case "payment_intent.payment_failed":
    case "payment_intent.canceled":
      return "payment_intent";
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
      return "checkout.session";
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
    case "customer.subscription.pending_update_applied":
    case "customer.subscription.pending_update_expired":
      return "subscription";
    case "invoice.created":
    case "invoice.updated":
    case "invoice.finalized":
    case "invoice.deleted":
    case "invoice.paid":
    case "invoice.payment_failed":
    case "invoice.voided":
    case "invoice.marked_uncollectible":
    case "invoice.payment_action_required":
    case "invoice.finalization_failed":
      return "invoice";
    case "payment_method.attached":
    case "payment_method.updated":
    case "payment_method.automatically_updated":
    case "payment_method.detached":
      return "payment method";
    case "subscription_schedule.updated":
    case "subscription_schedule.released":
    case "subscription_schedule.completed":
    case "subscription_schedule.canceled":
    case "subscription_schedule.aborted":
      return "subscription schedule";
    default:
      return "unsupported";
  }
}
