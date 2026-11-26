import { Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import { SynzaError } from "synza/effect";
import {
  assertInvoiceRevision,
  writeInvoiceProjection,
  type InvoiceProjection,
  type InvoiceProjectionTables,
  type InvoiceRevision,
} from "../invoice/projection.storage.ts";
import {
  InvoiceLineEvidenceReadSchema,
  PaymentSummariesSchema,
  type InvoiceLineEvidence,
  type PaymentSummary,
} from "../jazz/stripe.payloads.ts";

export type VerifiedInvoice = InvoiceProjection & {
  readonly status: "paid";
  readonly paymentSummaries: readonly PaymentSummary[];
  readonly lineEvidence: InvoiceLineEvidence;
};
export type InvoiceEvidenceTables = InvoiceProjectionTables;

const invalidEvidence = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Invoice evidence does not match the accepted purchase.",
  });

// @lat: [[stripeSchema#Stripe tables#Invoice summary]]
// Stage the financial projection and attribution in the assignment's transaction.
// Provider verification belongs to the caller; this boundary checks local identity.
export const recordVerifiedInvoice = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceEvidenceTables,
  options: {
    readonly customerRowId: string;
    readonly operationId: string;
    readonly assignmentId: string;
    readonly now: Date;
    readonly invoice: VerifiedInvoice;
    readonly expectedRevision: InvoiceRevision;
  },
) {
  const { invoice } = options;
  const syncedAt = yield* Schema.decodeEffect(Schema.Date)(invoice.syncedAt).pipe(
    Effect.mapError(invalidEvidence),
  );
  const lines = yield* Schema.decodeEffect(InvoiceLineEvidenceReadSchema)(
    invoice.lineEvidence,
  ).pipe(Effect.mapError(invalidEvidence));
  const payments = yield* Schema.decodeEffect(PaymentSummariesSchema)(
    invoice.paymentSummaries,
  ).pipe(Effect.mapError(invalidEvidence));
  if (
    lines.length === 0 ||
    !lines.some((line) => line.operationId === options.operationId) ||
    lines.some(
      (line) =>
        line.operationId === options.operationId &&
        line.assignmentId !== null &&
        line.assignmentId !== options.assignmentId,
    ) ||
    new Set(payments.map((payment) => payment.invoicePaymentId)).size !== payments.length
  )
    return yield* Effect.fail(invalidEvidence());
  const existing = yield* assertInvoiceRevision(
    tx,
    tables,
    invoice.invoiceId,
    options.expectedRevision,
  );
  if (existing && existing.customerId !== options.customerRowId) {
    return yield* Effect.fail(invalidEvidence());
  }
  const attributed = lines.map((line) =>
    line.operationId === options.operationId
      ? { ...line, assignmentId: options.assignmentId }
      : line,
  );
  if (existing?.lineEvidence != null) {
    const prior = yield* Schema.decodeUnknownEffect(InvoiceLineEvidenceReadSchema)(
      existing.lineEvidence,
    ).pipe(Effect.mapError(invalidEvidence));
    // A refresh cannot silently redirect previously accepted line attribution.
    if (
      prior.some(
        (line) =>
          !attributed.some(
            (next) =>
              next.lineId === line.lineId &&
              next.operationId === line.operationId &&
              next.assignmentId === line.assignmentId &&
              next.subscriptionId === line.subscriptionId &&
              next.subscriptionItemId === line.subscriptionItemId &&
              next.priceId === line.priceId &&
              next.periodStartsAt === line.periodStartsAt &&
              next.periodEndsAt === line.periodEndsAt,
          ),
      )
    )
      return yield* Effect.fail(invalidEvidence());
  }
  yield* writeInvoiceProjection(tx, tables, {
    customerRowId: options.customerRowId,
    invoice: { ...invoice, syncedAt },
    lineEvidence: attributed,
    expectedRevision: options.expectedRevision,
    now: options.now,
  });
});
