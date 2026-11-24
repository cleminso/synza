import { Effect, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";
import { SynzaError } from "synza/effect";
import {
  InvoiceLineEvidenceReadSchema,
  PaymentSummariesSchema,
  type InvoiceLineEvidence,
  type PaymentSummary,
} from "../jazz/stripe.payloads.ts";

export type VerifiedInvoice = {
  readonly invoiceId: string;
  readonly number: string | null;
  readonly description: string | null;
  readonly hostedUrl: string | null;
  readonly createdAt: Date;
  readonly periodStartAt: Date;
  readonly periodEndAt: Date;
  readonly status: "paid";
  readonly currency: string;
  readonly total: bigint;
  readonly amountPaid: bigint;
  readonly amountRemaining: bigint;
  readonly paymentSummaries: readonly PaymentSummary[];
  readonly lineEvidence: InvoiceLineEvidence;
  readonly syncedAt: Date;
};
type InvoiceRow = {
  id: string;
  customerId: string;
  lineEvidence: unknown;
};
// Native insert optionality differs from a fully verified observation. Keep
// proof requirements on VerifiedInvoice, not the generated table's insert type.
type InvoiceInsert = Pick<VerifiedInvoice,
  "invoiceId" | "createdAt" | "periodStartAt" | "periodEndAt" |
  "currency" | "total" | "amountPaid" | "amountRemaining"
> & {
  customerId: string;
  recordedAt: Date;
  updatedAt: Date;
  number?: string | null | undefined;
  description?: string | null | undefined;
  hostedUrl?: string | null | undefined;
  status?: "draft" | "open" | "paid" | "uncollectible" | "void" | null | undefined;
  paymentSummaries?: unknown;
  lineEvidence?: unknown;
  syncedAt?: Date | null | undefined;
};
export type InvoiceEvidenceTables = {
  synza_stripe_invoice: TableProxy<InvoiceRow, InvoiceInsert> & {
    where(filter: { invoiceId: string }): QueryBuilder<InvoiceRow>;
  };
};

const invalidEvidence = () => new SynzaError({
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
    lines.some((line) =>
      line.operationId === options.operationId &&
      line.assignmentId !== null && line.assignmentId !== options.assignmentId) ||
    new Set(payments.map((payment) => payment.invoicePaymentId)).size !== payments.length
  ) return yield* Effect.fail(invalidEvidence());
  const rows = yield* tx.all(tables.synza_stripe_invoice.where({ invoiceId: invoice.invoiceId }));
  const existing = rows[0];
  if (rows.length > 1 || (existing && existing.customerId !== options.customerRowId)) {
    return yield* Effect.fail(invalidEvidence());
  }
  const attributed = lines.map((line) => line.operationId === options.operationId
    ? { ...line, assignmentId: options.assignmentId }
    : line);
  if (existing?.lineEvidence != null) {
    const prior = yield* Schema.decodeUnknownEffect(InvoiceLineEvidenceReadSchema)(
      existing.lineEvidence,
    ).pipe(Effect.mapError(invalidEvidence));
    // A refresh cannot silently redirect previously accepted line attribution.
    if (prior.some((line) => !attributed.some((next) =>
      next.lineId === line.lineId &&
      next.operationId === line.operationId &&
      next.assignmentId === line.assignmentId &&
      next.subscriptionId === line.subscriptionId &&
      next.subscriptionItemId === line.subscriptionItemId &&
      next.priceId === line.priceId &&
      next.periodStartsAt === line.periodStartsAt &&
      next.periodEndsAt === line.periodEndsAt))
    ) return yield* Effect.fail(invalidEvidence());
  }
  const values = {
    ...invoice,
    customerId: options.customerRowId,
    lineEvidence: attributed,
    updatedAt: options.now,
    syncedAt,
  };
  if (existing) {
    yield* tx.update(tables.synza_stripe_invoice, existing.id, values);
  } else {
    yield* tx.insert(tables.synza_stripe_invoice, { ...values, recordedAt: options.now });
  }
});
