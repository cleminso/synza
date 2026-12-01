import { Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "synza/error";

import {
  writeInvoiceProjection,
  type InvoiceProjection,
  type InvoiceProjectionTables,
  type InvoiceRevision,
  type InvoiceScope,
} from "#invoice/projection.storage.ts";

export type VerifiedInvoice = InvoiceProjection & {
  readonly status: "paid";
};
export type InvoiceEvidenceTables = InvoiceProjectionTables;

const invalidEvidence = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Invoice evidence does not match the accepted purchase.",
  });

// @lat: [[stripeSchema#Stripe tables#Invoice summary]]
// Stage the financial projection in the assignment's transaction.
// Provider verification belongs to the caller; the writer checks scoped identity and revision.
export const recordVerifiedInvoice = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceEvidenceTables,
  options: {
    readonly customerRowId: string;
    readonly now: Date;
    readonly invoice: VerifiedInvoice;
    readonly expectedRevision: InvoiceRevision;
    readonly scope: InvoiceScope;
  },
) {
  const syncedAt = yield* Schema.decodeEffect(Schema.Date)(options.invoice.syncedAt).pipe(
    Effect.mapError(invalidEvidence),
  );
  yield* writeInvoiceProjection(tx, tables, {
    customerRowId: options.customerRowId,
    invoice: { ...options.invoice, syncedAt },
    expectedRevision: options.expectedRevision,
    now: options.now,
    scope: options.scope,
  });
});
