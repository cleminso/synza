import { Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";
import { SynzaError } from "synza/effect";
import type { InvoiceLineEvidence, PaymentSummary } from "../jazz/stripe.payloads.ts";

export type InvoiceProjection = {
  readonly invoiceId: string;
  readonly number: string | null;
  readonly description: string | null;
  readonly hostedUrl: string | null;
  readonly createdAt: Date;
  readonly periodStartAt: Date;
  readonly periodEndAt: Date;
  readonly status: "draft" | "open" | "paid" | "uncollectible" | "void" | null;
  readonly currency: string;
  readonly total: bigint;
  readonly amountPaid: bigint;
  readonly amountRemaining: bigint;
  readonly paymentSummaries: readonly PaymentSummary[] | null;
  readonly syncedAt: Date;
};

type StoredInvoiceRow = {
  id: string;
  customerId: string;
  lineEvidence: unknown;
  paymentSummaries?: unknown;
  observationRevision?: string | null | undefined;
};
type InvoiceRow = StoredInvoiceRow & { readonly $deletedAt: Date | null };
// Native table inserts permit omitted observations. The prepared projection
// above remains complete; table optionality must not weaken its proof boundary.
type InvoiceInsert = Pick<
  InvoiceProjection,
  | "invoiceId"
  | "createdAt"
  | "periodStartAt"
  | "periodEndAt"
  | "currency"
  | "total"
  | "amountPaid"
  | "amountRemaining"
> & {
  customerId: string;
  recordedAt: Date;
  updatedAt: Date;
  number?: string | null | undefined;
  description?: string | null | undefined;
  hostedUrl?: string | null | undefined;
  status?: InvoiceProjection["status"] | undefined;
  syncedAt?: Date | null | undefined;
  paymentSummaries?: unknown;
  lineEvidence?: unknown;
  observationRevision?: string | null | undefined;
};
export type InvoiceProjectionTables = {
  synza_stripe_invoice: TableProxy<StoredInvoiceRow, InvoiceInsert> & {
    where(filter: { invoiceId: string }): QueryBuilder<StoredInvoiceRow> & {
      includeDeleted(): {
        select(...columns: ["*", "$deletedAt"]): QueryBuilder<InvoiceRow>;
      };
    };
  };
};
export type InvoiceRevision = {
  readonly rowId: string;
  readonly revision: string | null;
} | null;

export class InvoiceObservationChanged extends SynzaError {
  constructor() {
    super({ code: "CONFLICT", message: "Invoice observations changed during verification." });
  }
}

export const readInvoiceProjection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceProjectionTables,
  invoiceId: string,
) {
  const rows = yield* tx.all(
    tables.synza_stripe_invoice.where({ invoiceId }).includeDeleted().select("*", "$deletedAt"),
  );
  if (rows.length > 1)
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Invoice ownership is ambiguous.",
      }),
    );
  return rows[0];
});

export const invoiceRevision = (row: StoredInvoiceRow | undefined): InvoiceRevision =>
  row ? { rowId: row.id, revision: row.observationRevision ?? null } : null;

export const sameInvoiceRevision = (left: InvoiceRevision, right: InvoiceRevision) =>
  left?.rowId === right?.rowId && left?.revision === right?.revision;

export const readInvoiceRevision = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceProjectionTables,
  invoiceId: string,
) {
  return invoiceRevision(yield* readInvoiceProjection(tx, tables, invoiceId));
});

export const assertInvoiceRevision = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceProjectionTables,
  invoiceId: string,
  expected: InvoiceRevision,
) {
  const row = yield* readInvoiceProjection(tx, tables, invoiceId);
  if (!sameInvoiceRevision(invoiceRevision(row), expected))
    return yield* Effect.fail(new InvoiceObservationChanged());
  return row;
});

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Capture the revision before provider reads. A database retry cannot make
// an old provider projection fresh; all invoice writers advance this token.
// Jazz history queries cannot read the transaction snapshot used for acceptance.
export const writeInvoiceProjection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceProjectionTables,
  options: {
    readonly customerRowId: string;
    readonly invoice: InvoiceProjection;
    readonly expectedRevision: InvoiceRevision;
    readonly now: Date;
    readonly deleteDraft?: true | undefined;
    /** Only the verified-evidence boundary supplies accepted line attribution. */
    readonly lineEvidence?: InvoiceLineEvidence | undefined;
  },
) {
  const { invoice } = options;
  const existing = yield* assertInvoiceRevision(
    tx,
    tables,
    invoice.invoiceId,
    options.expectedRevision,
  );
  if (existing && existing.customerId !== options.customerRowId)
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Invoice belongs to another Customer.",
      }),
    );
  if (options.deleteDraft && existing?.lineEvidence != null)
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Draft deletion conflicts with accepted invoice attribution.",
      }),
    );
  if (existing?.$deletedAt) {
    if (options.deleteDraft) return;
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "A deleted invoice cannot be restored.",
      }),
    );
  }
  const values = {
    ...invoice,
    customerId: options.customerRowId,
    lineEvidence: options.lineEvidence ?? existing?.lineEvidence ?? null,
    paymentSummaries: invoice.paymentSummaries ?? existing?.paymentSummaries ?? null,
    updatedAt: options.now,
    observationRevision: crypto.randomUUID(),
  };
  let rowId: string;
  if (existing) {
    yield* tx.update(tables.synza_stripe_invoice, existing.id, values);
    rowId = existing.id;
  } else {
    rowId = (yield* tx.insert(tables.synza_stripe_invoice, { ...values, recordedAt: options.now }))
      .id;
  }
  if (options.deleteDraft) yield* tx.delete(tables.synza_stripe_invoice, rowId);
});
