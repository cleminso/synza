import { Schema } from "effect";

import { nonnegativeCounter } from "#jazz/quantity.ts";

import { accountingError, type ReportResult } from "./entitlement.model.ts";
import type { Receipt } from "./entitlement.tables.ts";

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
