import { accountingError, type ReportResult } from "./entitlement.model.ts";
import type { Receipt } from "./entitlement.tables.ts";

export function readReceiptResult(receipt: Receipt): ReportResult {
  if (receipt.amount <= 0n || receipt.amount > BigInt(Number.MAX_SAFE_INTEGER))
    throw accountingError();
  return { success: receipt.success, consumed: receipt.success ? receipt.amount : 0n };
}
