/* Validate purchase commands and read requests. */
import { Data, Effect, Redacted, Schema } from "effect";

const customerId = Schema.NonEmptyString;
const key = Schema.Struct({ customerId, purchaseId: Schema.String.check(Schema.isUUID()) });
const command = Schema.Struct({
  customerId,
  planId: Schema.optional(Schema.NonEmptyString),
  purchaseId: Schema.optional(key.fields.purchaseId),
  forceCheckout: Schema.optional(Schema.Boolean),
  successUrl: Schema.optional(Schema.String),
  cancelUrl: Schema.optional(Schema.String),
});
const page = Schema.Struct({
  customerId,
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  offset: Schema.optional(Schema.Natural),
});

export type PurchaseKey = typeof key.Type;
export type PurchasePage = typeof page.Type;
export type Command = typeof command.Type;

export const readCommand = (raw: unknown) => decode(command, raw);
export const readKey = (raw: unknown) => decode(key, raw);
export const readPage = (raw: unknown) => decode(page, raw);

function decode<A>(schema: Schema.Decoder<A>, input: unknown) {
  return Schema.decodeUnknownEffect(schema)(input, { onExcessProperty: "error" }).pipe(
    Effect.mapError(
      (cause) =>
        new InvalidPurchaseInput({ reason: { _tag: "InputShape", cause: Redacted.make(cause) } }),
    ),
  );
}

type InputFailure =
  | { readonly _tag: "InputShape"; readonly cause: Redacted.Redacted<Schema.SchemaError> }
  | { readonly _tag: "PurchaseSelection"; readonly customerId: string }
  | { readonly _tag: "OneTimePlan"; readonly planId: string }
  | { readonly _tag: "CheckoutDestinations"; readonly customerId: string };
export class InvalidPurchaseInput extends Data.TaggedError("InvalidPurchaseInput")<{
  reason: InputFailure;
}> {}
