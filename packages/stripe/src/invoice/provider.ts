/* Accept finalized Stripe Invoice observations and list them by Customer. */
import { Data, Effect, Equal, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { Notify } from "synza/provider";

import { stripeCustomerOwner } from "#customer/provider.ts";
import type { StripeContext } from "#setup/context.ts";
import { withPrimaryFailure } from "#setup/error.ts";
import { preserveInvoiceLoss, subscriptionWork } from "#subscription/events.ts";
import { processWebhook, UnhandledWebhook } from "#webhook/processing.ts";
import type { Delivery } from "#webhook/verification.ts";

import { finalizedStatuses, invoiceSnapshot, invoiceSummary } from "./display.ts";
import { finalizationReason } from "./payment.ts";

// @lat: [[invoice#List invoices]]
export const invoices = Effect.fnUntraced(function* (
  tables: StripeContext["tables"],
  tx: JazzTransaction,
  customerId: string,
  limit: number,
  offset: number,
) {
  const rows = tables.synza_stripe_invoice;
  // Only finalized snapshots receive an observation timestamp. Legacy rows need a known status.
  const known = rows.where({ customerId, status: { in: [...finalizedStatuses] } });
  const unstated = rows.where({ customerId, status: null, observedAt: { isNull: false } });
  // Jazz cannot select IDs on a union. Count its disjoint inputs separately.
  const { length: knownCount } = yield* tx.all(known.select("id"));
  const { length: unstatedCount } = yield* tx.all(unstated.select("id"));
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
  invoiceId: string,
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
    ? processWebhook(db, tables, event, invoiceId, {
        read: work.read,
        rejected: (evidence, error) =>
          error instanceof InvoiceOwnerConflict
            ? work.preserveRestriction(evidence)
            : work.rejected(evidence, error),
        accept: Effect.fnUntraced(function* (
          tx: JazzTransaction,
          evidence: Effect.Success<typeof work.read>,
        ) {
          const { changed } = yield* work.accept(tx, evidence);
          return { changed, display: yield* project(tx) };
        }),
      })
    : processWebhook(
        db,
        tables,
        event,
        invoiceId,
        Effect.fnUntraced(function* (tx: JazzTransaction) {
          if (operation === "lifecycle") {
            // Never acknowledge outstanding lifecycle work as a display-only observation.
            const linked = yield* tx.one(
              tables.synza_stripe_subscription.where({ stripeInvoiceId: invoiceId }).select("id"),
            );
            if (
              Option.isSome(linked) ||
              Option.isSome(
                yield* tx.one(
                  tables.synza_stripe_subscription
                    .where({ replacementInvoiceId: invoiceId })
                    .select("id"),
                ),
              )
            )
              return yield* new UnhandledWebhook({ eventId: event.id, domain: "invoice" });
          }

          return { changed: undefined, display: yield* project(tx) };
        }),
      ).pipe(
        Effect.tapError((error) =>
          error instanceof UnhandledWebhook
            ? withPrimaryFailure(error, preserveInvoiceLoss(ctx, event, notify))
            : Effect.void,
        ),
      );
  // @lat: [[webhook#Failure results]]
  const result = yield* processing.pipe(
    Effect.tapError(() => (blocked ? reportFinalization(event, invoiceId) : Effect.void)),
  );
  if (Option.isNone(result)) return;
  const { changed, display } = result.value;
  if (blocked) yield* reportFinalization(event, invoiceId);
  if (display === "skipped")
    yield* Effect.logWarning("Skipped optional invoice display", { invoiceId });
  const invoice = display === "skipped" ? undefined : display;
  if (changed || invoice) yield* notify({ changed, invoice });

  // @lat: [[invoice#Synchronize invoice observations]]
  function* project(tx: JazzTransaction) {
    if (blocked) return;
    const snapshot = invoiceSnapshot(invoiceId, event.data.object);
    if (Option.isNone(snapshot)) return "skipped" as const;
    const { stripeCustomerId, summary } = snapshot.value;
    const owner = Option.getOrUndefined(yield* stripeCustomerOwner(tx, tables, stripeCustomerId));
    if (!owner) return;
    const { customerId, publicCustomerId } = owner;
    const rows = tables.synza_stripe_invoice;
    const matches = yield* tx.all(rows.where({ stripeInvoiceId: invoiceId }).limit(2));
    const [existing] = matches;
    if (matches.length > 1 || (existing && existing.customerId !== customerId))
      return yield* new InvoiceOwnerConflict();
    if (existing?.observedAt && existing.observedAt > observedAt) return;
    const values = { customerId, observedAt, ...summary };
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
      payload: { customerId: publicCustomerId, invoice },
    };
  }
});

// @lat: [[stripe#Verification by operation#Invoice evidence]]
function reportFinalization(event: Delivery, invoiceId: string) {
  const reason = finalizationReason(event.data.object);
  return Effect.logWarning("Invoice finalization failed", { eventId: event.id, invoiceId, reason });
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
