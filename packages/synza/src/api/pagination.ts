/* Apply list defaults and validate Customer-scoped financial reads. */
import { Data, Effect, Redacted, Schema } from "effect";

export const paginationFields = {
  limit: Schema.Int.check(Schema.isGreaterThan(0)).pipe(
    Schema.withDecodingDefault(Effect.succeed(50)),
  ),
  offset: Schema.Natural.pipe(Schema.withDecodingDefault(Effect.succeed(0))),
};
const page = Schema.Struct({ customerId: Schema.NonEmptyString, ...paginationFields });
export type FinancialPage = typeof page.Encoded;
const decodePage = Schema.decodeUnknownEffect(page, { onExcessProperty: "error" });

// @lat: [[billingApi#Financial query pagination]]
export const readPage = (raw: unknown) =>
  decodePage(raw).pipe(
    Effect.mapError((cause) => new InvalidFinancialPage({ cause: Redacted.make(cause) })),
  );

export function pageResult<Rows extends readonly unknown[]>(
  data: Rows,
  total: number,
  { limit, offset }: Schema.Struct.Type<typeof paginationFields>,
) {
  return { data, total, limit, offset, hasMore: offset + limit < total };
}

class InvalidFinancialPage extends Data.TaggedError("InvalidFinancialPage")<{
  cause: Redacted.Redacted<Schema.SchemaError>;
}> {}
