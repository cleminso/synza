/* Validate purchase commands and read requests. */
import { Data, Effect, Redacted, Schema, Struct } from "effect";

import { purchaseFields } from "#api/commands.ts";

const customerId = Schema.NonEmptyString;
const key = Schema.Struct({ customerId, purchaseId: purchaseFields.purchaseId });
const command = Schema.Struct({
  customerId,
  ...Struct.map(purchaseFields, Schema.optional),
});
const page = Schema.Struct({
  customerId,
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  offset: Schema.optional(Schema.Natural),
});

export type PurchaseKey = typeof key.Type;
export type PurchasePage = typeof page.Type;
export type Command = typeof command.Type;

// @lat: [[purchase#Handle uncertain payment]]
export const readCommand = Effect.fnUntraced(function* (raw: unknown) {
  const { customerId, planId, purchaseId, ...checkout } = yield* decode(command, raw);
  if (purchaseId && !planId) return { customerId, purchaseId, ...checkout } as const;
  if (planId && !purchaseId) return { customerId, planId, ...checkout } as const;
  return yield* new InvalidPurchaseInput({ reason: { _tag: "PurchaseSelection", customerId } });
});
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
