/* Accept finalized Stripe Invoice observations and list them by Customer. */
import { Data, Effect, Equal, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { Notify } from "synza/provider";

import { stripeCustomerOwner } from "#customer/provider.ts";
import type { StripeContext } from "#setup/context.ts";
import { processWebhook, UnhandledWebhook } from "#webhook/processing.ts";
import type { Delivery } from "#webhook/verification.ts";

import { finalizedStatuses, invoiceSnapshot, invoiceSummary } from "./display.ts";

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
  { db, tables, notify }: StripeContext & { readonly notify: Notify },
  event: Delivery,
  invoiceId: string,
  operation: "observation" | "lifecycle",
) {
  const snapshot = invoiceSnapshot(invoiceId, event.data.object);
  const observedAt = new Date(event.created * 1000);

  const accept = Effect.fnUntraced(function* (tx: JazzTransaction) {
    if (operation === "lifecycle") {
      if (!standaloneInvoice(event.data.object))
        return yield* new UnhandledWebhook({ eventId: event.id, domain: "invoice" });
      const linked = yield* tx.one(
        tables.synza_stripe_subscription.where({ stripeInvoiceId: invoiceId }).select("id"),
      );
      if (Option.isSome(linked))
        return yield* new UnhandledWebhook({ eventId: event.id, domain: "invoice" });
    }

    // @lat: [[invoice#Synchronize invoice observations]]
    if (Option.isNone(snapshot)) return "skipped" as const;
    const { stripeCustomerId, summary } = snapshot.value;
    const owner = yield* stripeCustomerOwner(tx, tables, stripeCustomerId);
    if (Option.isNone(owner)) return;
    const { customerId, publicCustomerId } = owner.value;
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
  });

  const result = yield* processWebhook(db, tables, event, invoiceId, accept);
  if (Option.isNone(result)) return;
  if (result.value === "skipped")
    return yield* Effect.logWarning("Skipped optional invoice display", { invoiceId });
  // @lat: [[webhook#Handler execution]]
  if (result.value) yield* notify(result.value);
});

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
