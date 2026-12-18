/* Validate pagination for Customer-scoped financial reads. */
import { Data, Effect, Redacted, Schema } from "effect";

const page = Schema.Struct({
  customerId: Schema.NonEmptyString,
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
  offset: Schema.optional(Schema.Natural),
});
export type FinancialPage = typeof page.Type;

// @lat: [[billingApi#Financial query pagination]]
export const readPage = Effect.fnUntraced(function* (raw: unknown) {
  const {
    customerId,
    limit = 50,
    offset = 0,
  } = yield* Schema.decodeUnknownEffect(page)(raw, { onExcessProperty: "error" }).pipe(
    Effect.mapError((cause) => new InvalidFinancialPage({ cause: Redacted.make(cause) })),
  );
  return { customerId, limit, offset };
});

class InvalidFinancialPage extends Data.TaggedError("InvalidFinancialPage")<{
  cause: Redacted.Redacted<Schema.SchemaError>;
}> {}
