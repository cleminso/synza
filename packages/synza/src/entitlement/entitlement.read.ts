import { Option, Schema } from "effect";
import {
  AllocationEventSchema,
  BoundaryEventSchema,
  CorrectionEventSchema,
  DeductionSchema,
} from "../jazz/billing.payloads.ts";
import { accountingError, type ReportResult } from "./entitlement.model.ts";
import type { Receipt } from "./entitlement.tables.ts";
import { nonnegativeCounter } from "../jazz/quantity.ts";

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

// @lat: [[storage#Exact quantity representation]]
// JSON quantities are canonical and nonnegative, but not limited to signed 64-bit.
const StoredQuantityText = Schema.String.check(
  Schema.isPattern(/^(0|[1-9][0-9]*)$/),
  Schema.isTrimmed(),
);

// Keep read validation separate from the schemas used to generate Jazz storage definitions.
export const AcceptedCoverageReadSchema = Schema.Array(
  Schema.Struct({
    startsAt: CanonicalInstantSchema,
    endsAt: Schema.NullOr(CanonicalInstantSchema),
  }),
);
export const AccountingEventsReadSchema = Schema.Array(
  Schema.Union([
    Schema.Struct({
      ...BoundaryEventSchema.fields,
      boundaryAt: InstantText,
      periodOrdinal: StoredQuantityText,
      decisionSequence: StoredQuantityText,
      previousLimit: StoredQuantityText,
      previousBaseConsumed: StoredQuantityText,
    }),
    Schema.Struct({
      ...AllocationEventSchema.fields,
      originalBoundaryAt: InstantText,
      before: StoredQuantityText,
      discardedByReplace: StoredQuantityText,
      allocated: StoredQuantityText,
    }),
    Schema.Struct({
      ...CorrectionEventSchema.fields,
      boundaryAt: InstantText,
      decisionSequence: StoredQuantityText,
    }),
  ]),
);
export const DeductionsReadSchema = Schema.Array(
  Schema.Struct({
    ...DeductionSchema.fields,
    quantity: StoredQuantityText,
  }),
);

const decodeDeductions = Schema.decodeUnknownSync(DeductionsReadSchema);
const isValidDate = Schema.is(Schema.Date);

export function readReceiptResult(receipt: Receipt): ReportResult {
  const deductions = decodeDeductions(receipt.deductions);
  const sum = deductions.reduce((total, deduction) => total + BigInt(deduction.quantity), 0n);
  nonnegativeCounter(receipt.decisionSequence);
  if (
    receipt.amount <= 0n ||
    receipt.amount > BigInt(Number.MAX_SAFE_INTEGER) ||
    receipt.consumed !== (receipt.success ? receipt.amount : 0n) ||
    sum !== receipt.consumed ||
    (!receipt.success && deductions.length !== 0) ||
    !isValidDate(receipt.decidedAt)
  )
    throw accountingError();
  return { success: receipt.success, consumed: receipt.consumed };
}
