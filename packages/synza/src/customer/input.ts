/* Decode Customer identifiers and profile fields without rereading rejected input. */
import { Data, Effect, Schema } from "effect";

class InvalidCustomerInput extends Data.TaggedError("InvalidCustomerInput")<{
  cause: Schema.SchemaError;
  message: string;
}> {}

// Check the container before Record can decode a Map or Date as an empty record.
export const metadata = Schema.Unknown.check(
  Schema.makeFilter((value) => {
    if (typeof value === "object" && value !== null) {
      const prototype = Object.getPrototypeOf(value);
      if (prototype === Object.prototype || prototype === null) return true;
    }
    return "Use a plain record of string metadata values.";
  }),
).pipe(Schema.decodeTo(Schema.Record(Schema.String, Schema.String)));
export const customerId = Schema.Struct({ id: Schema.NonEmptyString });
export type CustomerIdInput = typeof customerId.Type;
export const decodeCustomerId = customerInput(customerId);

export const profile = Schema.Struct({
  ...customerId.fields,
  name: Schema.optional(Schema.String),
  email: Schema.optional(Schema.String),
  metadata: Schema.optional(metadata),
});
export const decodeProfile = customerInput(profile);

export function customerInput<A>(schema: Schema.Decoder<A>) {
  const decode = Schema.decodeUnknownEffect(schema);
  return (input: unknown) =>
    decode(input).pipe(
      Effect.mapError((cause) => {
        // Do not invoke an input getter again while reporting a failed decode.
        const id: unknown =
          input == null ? undefined : Object.getOwnPropertyDescriptor(input, "id")?.value;
        const label = typeof id === "string" && id ? `Customer ${JSON.stringify(id)}` : "Customer";
        return new InvalidCustomerInput({ cause, message: `${label}: ${cause.message}` });
      }),
    );
}
