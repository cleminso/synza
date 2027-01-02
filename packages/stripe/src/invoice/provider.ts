/* Accept finalized Stripe Invoice observations and list them by Customer. */
import { Cause, Data, Effect, Equal, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { countIds } from "synza/provider";
import type { Notify } from "synza/provider";

import { stripeCustomerOwner } from "#customer/provider.ts";
import type { StripeContext } from "#setup/context.ts";
import { invoiceClaims } from "#subscription/agreement.ts";
import { preserveInvoiceLoss, subscriptionWork } from "#subscription/events.ts";
import { preserveWebhookFailure, processWebhook, UnhandledWebhook } from "#webhook/processing.ts";
import type { Delivery } from "#webhook/verification.ts";

import { finalizedStatuses, invoiceSnapshot, invoiceSummary } from "./display.ts";
import { finalizationReason } from "./payment.ts";

// @lat: [[invoice#List invoices]]
export const invoices = Effect.fnUntraced(function* (
  tables: StripeContext["tables"],
  tx: JazzTransaction,
  synzaCustomerId: string,
  limit: number,
  offset: number,
) {
  const rows = tables.synza_stripe_invoice;
  // Only finalized snapshots receive an observation timestamp. Legacy rows need a known status.
  const known = rows.where({
    synzaCustomerId,
    status: { in: [...finalizedStatuses] },
  });
  const unstated = rows.where({
    synzaCustomerId,
    status: null,
    observedAt: { isNull: false },
  });
  // Jazz cannot select IDs on a union. Count its disjoint inputs separately.
  const knownCount = yield* countIds(tx, known.select("id"));
  const unstatedCount = yield* countIds(tx, unstated.select("id"));
  const total = knownCount + unstatedCount;
  if (offset >= total) return { data: [], total };
  const page = yield* tx.all(
    tables
      .union([known, unstated])
      .orderBy("createdAt", "desc")
      .orderBy("stripeInvoiceId", "asc")
      .offset(offset)
      .limit(Math.min(limit, total - offset)),
  );
  return { total, data: page.map(invoiceSummary) };
});

// @lat: [[webhook#Duplicates, ordering, and retries]]
export const invoiceEvent = Effect.fnUntraced(function* (
  ctx: StripeContext,
  event: Delivery,
  stripeInvoiceId: string,
  operation: "observation" | "lifecycle",
  notify: Notify,
) {
  const { db, tables } = ctx;
  const observedAt = new Date(event.created * 1000);
  const blocked = event.type === "invoice.finalization_failed";

  const work =
    operation === "lifecycle" && !standaloneInvoice(event.data.object)
      ? subscriptionWork(ctx, event, notify)
      : undefined;
  const processing = work
    ? processWebhook(db, tables, event, stripeInvoiceId, {
        read: work.read,
        rejected: (evidence, error) =>
          error instanceof InvoiceOwnerConflict
            ? work.preserveRestriction(evidence)
            : work.rejected(evidence, error),
        accept: Effect.fnUntraced(function* (
          tx: JazzTransaction,
          evidence: Effect.Success<typeof work.read>,
        ) {
          const { occurrences } = yield* work.accept(tx, evidence);
          return { occurrences, display: yield* project(tx) };
        }),
      })
    : processWebhook(
        db,
        tables,
        event,
        stripeInvoiceId,
        Effect.fnUntraced(function* (tx: JazzTransaction) {
          // Never acknowledge outstanding lifecycle work as a display-only observation.
          if (operation === "lifecycle" && (yield* invoiceClaims(ctx, tx, stripeInvoiceId)).length)
            return yield* new UnhandledWebhook({ eventId: event.id, domain: "invoice" });

          return { occurrences: [] as const, display: yield* project(tx) };
        }),
      ).pipe(
        Effect.tapCauseFilter(Cause.findError, (error, cause) =>
          error instanceof UnhandledWebhook
            ? preserveWebhookFailure(cause, preserveInvoiceLoss(ctx, event, notify))
            : Effect.void,
        ),
      );
  // @lat: [[webhook#Failure results]]
  const result = yield* processing.pipe(
    Effect.tapError(() => (blocked ? reportFinalization(event, stripeInvoiceId) : Effect.void)),
  );
  if (Option.isNone(result)) return;
  const { occurrences, display } = result.value;
  if (blocked) yield* reportFinalization(event, stripeInvoiceId);
  if (display === "skipped")
    yield* Effect.logWarning("Skipped optional invoice display", { invoiceId: stripeInvoiceId });
  const invoice = display === "skipped" ? undefined : display;
  if (occurrences.length || invoice) yield* notify({ occurrences, invoice });

  // @lat: [[invoice#Synchronize invoice observations]]
  function* project(tx: JazzTransaction) {
    if (blocked) return;
    const snapshot = invoiceSnapshot(stripeInvoiceId, event.data.object);
    if (Option.isNone(snapshot)) return "skipped" as const;
    const { stripeCustomerId, summary } = snapshot.value;
    const owner = Option.getOrUndefined(yield* stripeCustomerOwner(tx, tables, stripeCustomerId));
    if (!owner) return;
    const { id: synzaCustomerId, customerId } = owner.customer;
    const rows = tables.synza_stripe_invoice;
    const matches = yield* tx.all(rows.where({ stripeInvoiceId }).limit(2));
    const [existing] = matches;
    if (matches.length > 1 || (existing && existing.synzaCustomerId !== synzaCustomerId))
      return yield* new InvoiceOwnerConflict();
    if (existing?.observedAt && existing.observedAt > observedAt) return;
    const values = { synzaCustomerId, observedAt, ...summary };
    if (existing) yield* tx.update(rows, existing.id, values);
    else yield* tx.insert(rows, values);

    // @lat: [[webhook#invoice.updated]]
    const invoice = invoiceSummary(summary);
    if (
      existing &&
      (existing.status !== null || existing.observedAt) &&
      Equal.equals(invoiceSummary(existing), invoice)
    )
      return;
    return {
      name: "invoice.updated" as const,
      payload: { customerId, invoice },
    };
  }
});

// @lat: [[stripe#Verification by operation#Invoice evidence]]
function reportFinalization(event: Delivery, stripeInvoiceId: string) {
  const reason = finalizationReason(event.data.object);
  return Effect.logWarning("Invoice finalization failed", {
    eventId: event.id,
    invoiceId: stripeInvoiceId,
    reason,
  });
}

// @lat: [[stripe#Verification by operation#Invoice evidence]]
const standaloneInvoice = Schema.is(
  Schema.Struct({
    subscription: Schema.optionalKey(Schema.Null),
    parent: Schema.NullOr(
      Schema.Struct({
        type: Schema.Literal("quote_details"),
        subscription_details: Schema.optionalKey(Schema.Null),
      }),
    ),
    billing_reason: Schema.optionalKey(
      Schema.NullOr(
        Schema.Literals(["manual", "quote_accept", "automatic_pending_invoice_item_invoice"]),
      ),
    ),
  }),
);

class InvoiceOwnerConflict extends Data.TaggedError("InvoiceOwnerConflict") {}
