import { Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import type { InvoiceSummary } from "synza";
import { SynzaError } from "synza/error";

import type {
  SynzaStripeInvoice,
  SynzaStripeInvoiceInsert,
} from "#jazz/managed-app/jazz.generated.ts";
import {
  decodeWebhookEventInput,
  hasValidWebhookState,
  type WebhookTables,
} from "#webhooks/inbox.ts";

export type InvoiceProjection = InvoiceSummary;

type StoredInvoiceRow = Pick<
  SynzaStripeInvoice,
  "id" | "customerId" | "status" | "observationRevision"
>;
type InvoiceRow = StoredInvoiceRow & { readonly $deletedAt: Date | null };
export type InvoiceScope = { readonly accountId: string; readonly livemode: boolean };
// Native table inserts permit omitted observations. The prepared projection
// above remains complete; table optionality must not weaken its proof boundary.
export type InvoiceProjectionTables = {
  synza_stripe_webhook_event: WebhookTables["synza_stripe_webhook_event"];
  synza_stripe_invoice: TableProxy<StoredInvoiceRow, SynzaStripeInvoiceInsert> & {
    where(filter: { invoiceId: string }): QueryBuilder<StoredInvoiceRow> & {
      includeDeleted(): {
        select(...columns: ["*", "$deletedAt"]): QueryBuilder<InvoiceRow>;
      };
    };
  };
};
// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Only accepted deletion is terminal. Pending and blocked receipts are still work.
export const hasCompletedInvoiceDeletion = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceProjectionTables,
  invoiceId: string,
  scope: InvoiceScope,
) {
  if (!scope.accountId || typeof scope.livemode !== "boolean")
    return yield* Effect.fail(
      new SynzaError({ code: "OUTCOME_UNKNOWN", message: "Invoice destination is unavailable." }),
    );
  const receipts = yield* tx.all(
    tables.synza_stripe_webhook_event.where({ invoiceId, type: "invoice.deleted" }),
  );
  for (const receipt of receipts) {
    if (receipt.accountId !== scope.accountId || receipt.livemode !== scope.livemode) continue;
    if (
      receipt.type !== "invoice.deleted" ||
      receipt.invoiceId !== invoiceId ||
      !hasValidWebhookState(receipt)
    )
      return yield* Effect.fail(
        new SynzaError({
          code: "OUTCOME_UNKNOWN",
          message: "Invoice deletion evidence is invalid.",
        }),
      );
    if (receipt.status === "processed") return true;
    yield* decodeWebhookEventInput(receipt);
  }
  return false;
});
export const assertInvoiceNotDeleted = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceProjectionTables,
  invoiceId: string,
  scope: InvoiceScope,
) {
  if (yield* hasCompletedInvoiceDeletion(tx, tables, invoiceId, scope))
    return yield* Effect.fail(
      new SynzaError({ code: "OUTCOME_UNKNOWN", message: "A deleted invoice cannot be restored." }),
    );
});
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
  scope: InvoiceScope,
) {
  yield* assertInvoiceNotDeleted(tx, tables, invoiceId, scope);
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
    readonly scope: InvoiceScope;
    readonly purpose?: "subscriptionAcceptance" | "invoiceObservation" | undefined;
  },
) {
  const { invoice } = options;
  const existing = yield* readWritableInvoiceProjection(
    tx,
    tables,
    invoice.invoiceId,
    options.customerRowId,
    options.scope,
  );
  if (!sameInvoiceRevision(invoiceRevision(existing), options.expectedRevision)) {
    if (options.purpose === "subscriptionAcceptance") return false;
    return yield* Effect.fail(new InvoiceObservationChanged());
  }
  const values = {
    ...invoice,
    customerId: options.customerRowId,
    observationRevision: crypto.randomUUID(),
  };
  if (existing) {
    yield* tx.update(tables.synza_stripe_invoice, existing.id, values);
  } else {
    yield* tx.insert(tables.synza_stripe_invoice, values);
  }
  return true;
});

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Display can be skipped, but a contradictory owner or terminal fact cannot.
export const readWritableInvoiceProjection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceProjectionTables,
  invoiceId: string,
  customerRowId: string,
  scope: InvoiceScope,
) {
  yield* assertInvoiceNotDeleted(tx, tables, invoiceId, scope);
  const existing = yield* readInvoiceProjection(tx, tables, invoiceId);
  if (existing && existing.customerId !== customerRowId)
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Invoice belongs to another Customer.",
      }),
    );
  if (existing?.$deletedAt) {
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "A deleted invoice cannot be restored.",
      }),
    );
  }
  return existing;
});

// A signed draft deletion needs no historical financial projection.
export const deleteDraftInvoiceProjection = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: InvoiceProjectionTables,
  options: {
    readonly invoiceId: string;
    readonly customerRowId: string;
    readonly expectedRevision: InvoiceRevision;
  },
) {
  const existing = yield* assertInvoiceRevision(
    tx,
    tables,
    options.invoiceId,
    options.expectedRevision,
  );
  if (!existing) return;
  if (
    existing.customerId !== options.customerRowId ||
    (existing.status !== null && existing.status !== "draft")
  )
    return yield* Effect.fail(
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Draft deletion conflicts with invoice ownership or non-draft state.",
      }),
    );
  if (existing.$deletedAt) return;
  yield* tx.update(tables.synza_stripe_invoice, existing.id, {
    observationRevision: crypto.randomUUID(),
  });
  yield* tx.delete(tables.synza_stripe_invoice, existing.id);
});
