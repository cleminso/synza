/* Locate missing Start resources without repeating a Stripe creation request. */
import { Effect } from "effect";
import type Stripe from "stripe";

import { options } from "#setup/protocol.ts";
import { id, invalidResponse, read, validId, validPage } from "#setup/read.ts";

import { StartUnknown } from "./requests.ts";
import type { StartBinding } from "./start.ts";

// @lat: [[stripe#Operation identity and correlation]]
export const findStart = Effect.fnUntraced(function* (
  client: Stripe,
  start: {
    readonly binding: StartBinding;
    readonly stripeSubscriptionId?: string | undefined;
    readonly sessionId?: string | undefined;
  },
  need: "terms" | "invoice" | "payment",
) {
  const { stripeSubscriptionId, sessionId } = start;
  const {
    id: selectionId,
    paymentRoute: route,
    stripeCustomerMapping: { stripeCustomerId },
  } = start.binding;
  if (route === "direct" && stripeSubscriptionId)
    return yield* retrieveSubscription(client, stripeSubscriptionId, need);
  if (sessionId)
    return yield* read(sessionId, "checkout.sessions.retrieve", () =>
      client.checkout.sessions.retrieve(sessionId, {}, options),
    );
  const seen = new Set<string>();
  let match: Stripe.Subscription | Stripe.Checkout.Session | undefined;
  let cursor: string | undefined;
  while (true) {
    const params = { limit: 100, ...(cursor && { starting_after: cursor }) };
    const page =
      route === "checkout"
        ? yield* read(selectionId, "checkout.sessions.list", () =>
            client.checkout.sessions.list(
              {
                ...params,
                ...(stripeSubscriptionId
                  ? { subscription: stripeSubscriptionId }
                  : { customer: stripeCustomerId }),
              },
              options,
            ),
          )
        : yield* read(selectionId, "subscriptions.list", () =>
            client.subscriptions.list(
              {
                ...params,
                customer: stripeCustomerId,
                status: "all",
                expand: ["data.latest_invoice"],
              },
              options,
            ),
          );
    if (!validPage(page) || (page.has_more && !page.data.length))
      return yield* invalidResponse(selectionId, "Start page");
    for (const row of page.data) {
      if (
        !validId(row?.id) ||
        seen.has(row.id) ||
        id(row.customer) !== stripeCustomerId ||
        row.object !== (route === "checkout" ? "checkout.session" : "subscription")
      )
        return yield* invalidResponse(selectionId, "Start resource");
      seen.add(row.id);
      cursor = row.id;
      const reference =
        row.object === "subscription"
          ? row.metadata?.synza_subscription_id
          : row.client_reference_id;
      if (reference !== selectionId) continue;
      if (match) return yield* new StartUnknown({ field: "ambiguous Start" });
      match = row;
    }
    if (!page.has_more) break;
  }
  if (!match) return yield* new StartUnknown({ field: "missing Start" });
  return match;
});

export function retrieveSubscription(
  client: Stripe,
  stripeSubscriptionId: string,
  need: "terms" | "invoice" | "payment" | "upgrade",
) {
  const expand =
    need === "upgrade"
      ? { expand: ["default_payment_method"] }
      : need === "terms"
        ? {}
        : { expand: [need === "payment" ? "latest_invoice.payments" : "latest_invoice"] };
  return read(stripeSubscriptionId, "subscriptions.retrieve", () =>
    client.subscriptions.retrieve(stripeSubscriptionId, expand, options),
  );
}

export function retrieveInvoice(client: Stripe, stripeInvoiceId: string, webhook: boolean) {
  return read(stripeInvoiceId, "invoices.retrieve", () =>
    client.invoices.retrieve(
      stripeInvoiceId,
      webhook ? {} : { expand: ["payments.data.payment.payment_intent"] },
      options,
    ),
  );
}

// @lat: [[stripe#Operation identity and correlation]]
export const creationInvoice = Effect.fnUntraced(function* (
  client: Stripe,
  subscription: Stripe.Subscription,
  stripeInvoiceId: string | undefined,
  origin: "creation" | "recovery",
  webhook: boolean,
) {
  const latest = subscription.latest_invoice;
  const reference = stripeInvoiceId ?? id(latest);
  if (reference !== null) {
    if (!validId(reference)) return yield* invalidResponse(subscription.id, "Invoice ID");
    const invoice =
      typeof latest === "object" && latest?.id === reference
        ? latest
        : yield* retrieveInvoice(client, reference, webhook);
    if (invoice?.id !== reference) return yield* invalidResponse(reference, "Invoice");
    if (
      origin === "creation" ||
      stripeInvoiceId ||
      invoice.billing_reason === "subscription_create"
    )
      return invoice;
  }
  if (origin === "creation") return yield* invalidResponse(subscription.id, "creation Invoice");

  // Renewal may have advanced latest_invoice before recovery.
  let match: Stripe.Invoice | undefined;
  let cursor: string | undefined;
  const seen = new Set<string>();
  while (true) {
    const page = yield* read(subscription.id, "invoices.list", () =>
      client.invoices.list(
        { subscription: subscription.id, limit: 100, ...(cursor && { starting_after: cursor }) },
        options,
      ),
    );
    if (!validPage(page) || (page.has_more && !page.data.length))
      return yield* invalidResponse(subscription.id, "Invoice page");
    for (const row of page.data) {
      if (row?.object !== "invoice" || !validId(row.id) || seen.has(row.id))
        return yield* invalidResponse(subscription.id, "Invoice");
      cursor = row.id;
      seen.add(row.id);
      if (row.billing_reason !== "subscription_create") continue;
      if (match) return yield* invalidResponse(subscription.id, "ambiguous creation Invoice");
      match = row;
    }
    if (!page.has_more) break;
  }
  if (!match) return yield* invalidResponse(subscription.id, "missing creation Invoice");
  return match;
});
