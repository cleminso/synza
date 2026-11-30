import { Option, Schema } from "effect";

import { nonnegativeCounter } from "#jazz/quantity.ts";

import { accountingError, type ReportResult } from "./entitlement.model.ts";
import type { Receipt } from "./entitlement.tables.ts";

const decodeDate = Schema.decodeUnknownOption(Schema.DateFromString);

// @lat: [[schema#Representation status#Embedded JSON encoding]]
// Native parsing permits offsets and rollover dates. Stored instants must round-trip exactly.
const InstantText = Schema.String.check(
  Schema.makeFilter<string>(
    (value) =>
      value.length === 24 &&
      Option.exists(decodeDate(value), (date) => date.toISOString() === value),
  ),
);
export const CanonicalInstantSchema = InstantText.pipe(Schema.decodeTo(Schema.DateFromString));

// Keep read validation separate from the schemas used to generate Jazz storage definitions.
export const AcceptedCoverageReadSchema = Schema.Array(
  Schema.Struct({
    startsAt: CanonicalInstantSchema,
    endsAt: Schema.NullOr(CanonicalInstantSchema),
  }),
);
const isValidDate = Schema.is(Schema.Date);

export function readReceiptResult(receipt: Receipt): ReportResult {
  nonnegativeCounter(receipt.decisionSequence);
  if (
    receipt.amount <= 0n ||
    receipt.amount > BigInt(Number.MAX_SAFE_INTEGER) ||
    receipt.consumed !== (receipt.success ? receipt.amount : 0n) ||
    !isValidDate(receipt.decidedAt)
  )
    throw accountingError();
  return { success: receipt.success, consumed: receipt.consumed };
}
