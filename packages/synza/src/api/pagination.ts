/* Apply list defaults and validate Customer-scoped financial reads. */
import { Data, Effect, Redacted, Schema } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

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

type IdPage = QueryBuilder<{ id: string }>;

// Jazz has no aggregate count. Page the ID projection in its default ID order,
// independently of the display order, inside the same serializable snapshot.
export const countIds = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  ids: { limit(size: number): IdPage & { after(row: { id: string }): IdPage } },
) {
  const size = 256;
  const page = ids.limit(size);
  let total = 0;
  let rows = yield* tx.all(page);
  while (rows.length === size) {
    total += size;
    rows = yield* tx.all(page.after(rows[size - 1]));
  }
  return total + rows.length;
});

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
