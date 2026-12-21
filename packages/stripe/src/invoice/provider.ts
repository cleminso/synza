/* Accept finalized Stripe Invoice observations and list them by Customer. */
import { Data, Effect, Equal, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { Notify } from "synza/provider";

import { stripeCustomerOwner } from "#customer/provider.ts";
import type { StripeContext } from "#setup/context.ts";
import { readSubscription, acceptSubscription } from "#subscription/events.ts";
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
  const subscription = operation === "lifecycle" && !standaloneInvoice(event.data.object);
  const observedAt = new Date(event.created * 1000);
  const blocked = event.type === "invoice.finalization_failed";

  const accept = Effect.fnUntraced(function* (
    tx: JazzTransaction,
    mappingId?: string,
    verifiedOwner?: Option.Option.Value<Effect.Success<ReturnType<typeof stripeCustomerOwner>>>,
  ) {
    if (operation === "lifecycle" && !subscription) {
      const linked = yield* tx.one(
        tables.synza_stripe_subscription.where({ stripeInvoiceId: invoiceId }).select("id"),
      );
      if (Option.isSome(linked))
        return yield* new UnhandledWebhook({ eventId: event.id, domain: "invoice" });
    }

    // @lat: [[invoice#Synchronize invoice observations]]
    if (blocked) return;
    const snapshot = invoiceSnapshot(invoiceId, event.data.object);
    if (Option.isNone(snapshot)) return "skipped" as const;
    const { stripeCustomerId, summary } = snapshot.value;
    const owner =
      verifiedOwner ??
      Option.getOrUndefined(yield* stripeCustomerOwner(tx, tables, stripeCustomerId));
    if (!owner) return;
    if (mappingId && owner.mappingId !== mappingId) return yield* new InvoiceOwnerConflict();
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
    return { name: "invoice.updated" as const, payload: { customerId: publicCustomerId, invoice } };
  });

  const result = subscription
    ? yield* processWebhook(db, tables, event, invoiceId, {
        read: Effect.gen(function* () {
          if (blocked) yield* reportFinalization(event, invoiceId);
          return yield* readSubscription(ctx, event, invoiceId);
        }),
        accept: Effect.fnUntraced(function* (tx, payment) {
          const { changed, owner, unfinished } = yield* acceptSubscription(tx, ctx, payment);
          const display = unfinished ? undefined : yield* accept(tx, payment.mappingId, owner);
          return { changed, display, unfinished };
        }),
      })
    : yield* processWebhook(db, tables, event, invoiceId, (tx) =>
        Effect.map(accept(tx), (display) => ({
          changed: undefined,
          display,
          unfinished: undefined,
        })),
      );
  if (Option.isNone(result)) return;
  if (blocked && !subscription) return yield* reportFinalization(event, invoiceId);

  const { changed, display, unfinished } = result.value;
  const invoice = display === "skipped" ? undefined : display;
  if (changed || invoice) yield* notify({ changed, invoice });
  if (unfinished) return yield* unfinished;
  if (display === "skipped")
    return yield* Effect.logWarning("Skipped optional invoice display", { invoiceId });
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
