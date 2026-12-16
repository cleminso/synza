/* Store optional Stripe invoice display and remove deleted drafts with their receipts. */
import { Array, Data, Effect, Option } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "synza/provider";

import { stripeCustomerOwner } from "#customer/provider.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import { validId } from "#setup/read.ts";
import { processWebhook } from "#webhook/processing.ts";
import type { WebhookTables } from "#webhook/processing.ts";

import { invoiceCustomerId, invoiceSnapshot } from "./display.ts";
import type { InvoiceSnapshot } from "./display.ts";

export function invoiceObservations(db: JazzDb, tables: InvoiceTables & WebhookTables) {
  // @lat: [[webhookProcessing#Delivery verification]]
  const invoiceEvent = Effect.fnUntraced(function* (
    event: {
      readonly id: string;
      readonly type: string;
      readonly data: { readonly object: unknown };
    },
    resource: { readonly id: string; readonly object: string },
  ) {
    if (event.type === "invoice.deleted") {
      yield* processWebhook(
        db,
        tables,
        event,
        resource,
        () => Effect.void,
        (tx) => deleteInvoice(tx, resource.id),
      );
      return;
    }
    const owner = yield* processWebhook(
      db,
      tables,
      event,
      resource,
      () => Effect.void,
      (tx) => invoiceOwner(tx, resource.id, invoiceCustomerId(event.data.object)),
    );
    if (Option.isNone(owner)) return;
    yield* displayInvoice(resource.id, event.data.object, owner);
  });

  // @lat: [[invoice#Synchronize invoice observations]]
  const displayInvoice = Effect.fnUntraced(function* (
    invoiceId: string,
    input: unknown,
    expectedOwner: Option.Option<InvoiceOwner>,
  ) {
    const prepared = invoiceSnapshot(input);
    if (Option.isSome(prepared) && prepared.value.summary.stripeInvoiceId === invoiceId) {
      const outcome = yield* billingTransaction(db, (tx) =>
        observeInvoice(tx, prepared.value, expectedOwner),
      ).pipe(Effect.orElseSucceed(() => "skipped" as const));
      if (outcome === "recorded") return outcome;
    }
    yield* Effect.logWarning("Skipped optional invoice display", { invoiceId });
    return "skipped" as const;
  });

  const observeInvoice = Effect.fnUntraced(function* (
    tx: JazzTransaction,
    prepared: InvoiceSnapshot,
    expectedOwner: Option.Option<InvoiceOwner>,
  ) {
    const { stripeCustomerId, summary } = prepared;
    const currentOwner = yield* invoiceOwner(tx, summary.stripeInvoiceId, stripeCustomerId);
    if (
      Option.isSome(expectedOwner) &&
      (expectedOwner.value.customerId !== currentOwner.customerId ||
        expectedOwner.value.stripeCustomerId !== currentOwner.stripeCustomerId)
    )
      return "skipped" as const;
    const { customerId } = currentOwner;
    // @lat: [[webhookProcessing#Retention and removal]]
    const { stripeInvoiceId } = summary;
    const deleted = yield* tx.one(
      tables.synza_stripe_webhook_event.where({
        stripeResourceId: stripeInvoiceId,
        eventType: "invoice.deleted",
        status: "processed",
      }),
    );
    if (Option.isSome(deleted)) return "skipped" as const;
    const invoices = tables.synza_stripe_invoice;
    const rows = yield* tx.all(invoices.where({ stripeInvoiceId }));
    if (rows.length > 1) return "skipped" as const;
    const existing = Array.head(rows);
    const values = { customerId, ...summary };
    if (Option.isSome(existing)) {
      if (existing.value.customerId !== customerId) return "skipped" as const;
      yield* tx.update(invoices, existing.value.id, values);
    } else {
      yield* tx.insert(invoices, values);
    }
    return "recorded" as const;
  });

  const invoiceOwner = Effect.fnUntraced(function* (
    tx: JazzTransaction,
    stripeInvoiceId: string,
    stripeCustomerId: string | null,
  ) {
    const unresolved = new UnresolvedInvoiceOwner({ stripeInvoiceId });
    if (!validId(stripeCustomerId)) return yield* unresolved;
    const owner = yield* stripeCustomerOwner(tx, tables, stripeCustomerId);
    return yield* Effect.fromOption(owner, () => unresolved);
  });

  // @lat: [[webhookProcessing#Retention and removal]]
  const deleteInvoice = Effect.fnUntraced(function* (tx: JazzTransaction, stripeInvoiceId: string) {
    const invoices = tables.synza_stripe_invoice;
    const rows = yield* tx.all(invoices.where({ stripeInvoiceId }));
    for (const row of rows) yield* tx.delete(invoices, row.id);
  });

  return { invoiceEvent, displayInvoice };
}

interface InvoiceOwner {
  readonly customerId: string;
  readonly stripeCustomerId: string;
}

class UnresolvedInvoiceOwner extends Data.TaggedError("UnresolvedInvoiceOwner")<{
  stripeInvoiceId: string;
}> {}

export type InvoiceTables = Pick<
  typeof app,
  "synza_stripe_customer" | "synza_stripe_invoice" | "synza_stripe_webhook_event"
>;
