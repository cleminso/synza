/* Authenticate Stripe snapshots before the application routes them. */
import { Data, Effect, Redacted, Schema } from "effect";
import Stripe from "stripe";

import { apiVersion } from "#setup/protocol.ts";

// @lat: [[webhookProcessing#Delivery verification]]
export const verifyDelivery = Effect.fnUntraced(function* (
  client: Stripe,
  config: WebhookConfig,
  body: string,
  signature: string,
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
  return yield* validateSnapshot(config, body);
});

// Validate the same envelope after authenticated retrieval or signature verification.
export const validateSnapshot = Effect.fnUntraced(function* (config: WebhookConfig, body: string) {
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

export interface WebhookConfig {
  readonly secret: string;
  readonly account: string;
  readonly livemode: boolean;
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
    created: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 8640000000000 })),
    livemode: Schema.Boolean,
    data: Schema.Struct({ object: Schema.Unknown }),
    request: Schema.optionalKey(
      Schema.NullOr(
        Schema.Struct({ idempotency_key: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
      ),
    ),
  }),
);
const decodeEvent = Schema.decodeUnknownEffect(Delivery);

export const decodeResource = Schema.decodeUnknownEffect(
  Schema.Struct({ object: Schema.String, id: identifier, mode: Schema.optionalKey(Schema.String) }),
);

export const invalidResource = (eventId: string) => (cause: Schema.SchemaError) =>
  new InvalidDelivery({ reason: { _tag: "ResourceShape", eventId, cause: Redacted.make(cause) } });

class InvalidWebhookSignature extends Data.TaggedError("InvalidWebhookSignature") {}
export class InvalidDelivery extends Data.TaggedError("InvalidWebhookPayload")<{
  reason:
    | { readonly _tag: "Body" }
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

export type Delivery = typeof Delivery.Type;
