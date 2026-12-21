/* Resolve the existing payment continuation for a verified unpaid initial invoice. */
import { Effect, Predicate, Result, Schema } from "effect";
import type Stripe from "stripe";

import { authenticationAction } from "#payment-method/authentication.ts";
import { options } from "#setup/protocol.ts";
import { id, invalidResponse, paymentUrl, read, validId, validPage } from "#setup/read.ts";

// @lat: [[invoice#Payment attention]]
export const resolveInvoicePayment = Effect.fnUntraced(function* (
  client: Stripe,
  invoice: Stripe.Invoice,
  stripeCustomerId: string,
) {
  if (invoice?.object !== "invoice" || !validId(invoice.id))
    return yield* invalidResponse("invoice", "invoice identity");
  if (!validId(stripeCustomerId) || id(invoice.customer) !== stripeCustomerId)
    return yield* invalidResponse(invoice.id, "invoice Customer");
  const intent =
    invoice.status === "open" ? yield* currentIntent(client, invoice, stripeCustomerId) : undefined;
  return yield* Effect.fromResult(continuation(invoice, intent));
});

// @lat: [[subscription#Subscription results]]
function continuation(invoice: Stripe.Invoice, intent?: Stripe.PaymentIntent) {
  return Result.gen(function* () {
    if (invoice.status === "draft") {
      const error = invoice.last_finalization_error;
      if (error == null) return pending;
      if (typeof error.type !== "string" || !error.type.trim())
        return yield* Result.fail(invalidResponse(invoice.id, "last_finalization_error"));
      return { _tag: "FinalizationFailed", reason: finalizationReason(invoice) } as const;
    }
    if (invoice.status !== "open")
      return yield* Result.fail(invalidResponse(invoice.id, "open invoice"));
    switch (intent?.status) {
      case "processing":
      case "succeeded":
      case "requires_capture":
        return pending;
      case "requires_confirmation":
      case "requires_action":
      case "requires_payment_method":
      case "canceled":
      case undefined:
        break;
      default:
        return yield* Result.fail(invalidResponse(invoice.id, "PaymentIntent status"));
    }

    // @lat: [[billingApi#Shared representations]]
    if (
      intent?.status === "requires_action" &&
      intent.next_action?.type === "use_stripe_sdk" &&
      intent.client_secret != null
    ) {
      const secret = intent.client_secret;
      if (typeof secret !== "string" || !secret || /\s/.test(secret))
        return yield* Result.fail(invalidResponse(invoice.id, "client_secret"));
      return {
        _tag: "Authentication",
        requiredAction: authenticationAction(intent.id, secret),
      } as const;
    }
    const hostedUrl = paymentUrl(invoice.hosted_invoice_url);
    if (!hostedUrl) return { _tag: "NoContinuation" } as const;
    return {
      _tag: "HostedInvoice",
      paymentUrl: hostedUrl,
      ...(Number.isSafeInteger(invoice.total) && {
        invoice: {
          invoiceId: invoice.id,
          currency: invoice.currency,
          status: "open" as const,
          totalAmount: invoice.total,
          hostedUrl,
        },
      }),
    } as const;
  });
}

// @lat: [[stripe#Verification by operation#Invoice evidence]]
export function finalizationReason(input: unknown) {
  const tax = Predicate.hasProperty(input, "automatic_tax") ? input.automatic_tax : null;
  const status = Predicate.hasProperty(tax, "status") ? tax.status : null;
  const error = Predicate.hasProperty(input, "last_finalization_error")
    ? input.last_finalization_error
    : null;
  const code = Predicate.hasProperty(error, "code") ? error.code : null;
  if (status === "requires_location_inputs" || code === "customer_tax_location_invalid")
    return "customer_location";
  if (status === "failed" || (Predicate.hasProperty(error, "type") && error.type === "api_error"))
    return "provider";
  return "unknown";
}

// @lat: [[stripe#Verification by operation]]
const currentIntent = Effect.fnUntraced(function* (
  client: Stripe,
  invoice: Stripe.Invoice,
  stripeCustomerId: string,
) {
  if (typeof invoice.currency !== "string" || !/^[a-z]{3}$/.test(invoice.currency))
    return yield* invalidResponse(invoice.id, "open invoice");
  const reference = yield* defaultIntent(client, invoice);
  if (reference === undefined) return;
  const intent =
    typeof reference === "string"
      ? yield* read(invoice.id, "read invoice PaymentIntent", () =>
          client.paymentIntents.retrieve(reference, {}, options),
        )
      : reference;
  if (
    intent?.object !== "payment_intent" ||
    intent.id !== id(reference) ||
    id(intent.customer) !== stripeCustomerId ||
    intent.currency !== invoice.currency ||
    typeof intent.status !== "string"
  )
    return yield* invalidResponse(invoice.id, "PaymentIntent binding");
  return intent;
});

// Require explicit pagination completion before accepting a unique default payment.
const defaultIntent = Effect.fnUntraced(function* (client: Stripe, invoice: Stripe.Invoice) {
  const seen = new Set<string>();
  let selected: string | Stripe.PaymentIntent | undefined;
  let cursor: string | undefined;
  let page = invoice.payments;
  while (true) {
    if (page === undefined) {
      page = yield* read(invoice.id, "list InvoicePayments", () =>
        client.invoicePayments.list(
          {
            invoice: invoice.id,
            // An embedded page can end on a canceled or paid payment. Keep its cursor unfiltered.
            ...(invoice.payments === undefined && { status: "open" }),
            ...(cursor && { starting_after: cursor }),
            expand: ["data.payment.payment_intent"],
          },
          options,
        ),
      );
    }
    if (!validPage(page)) return yield* invalidResponse(invoice.id, "InvoicePayments");
    for (const item of page.data) {
      if (
        !isInvoicePayment(item) ||
        !validId(item.id) ||
        seen.has(item.id) ||
        id(item.invoice) !== invoice.id ||
        item.currency !== invoice.currency
      )
        return yield* invalidResponse(invoice.id, "InvoicePayment binding");
      seen.add(item.id);
      if (!item.is_default || item.status !== "open") continue;
      const payment = item.payment;
      const reference = payment?.payment_intent;
      if (
        selected !== undefined ||
        payment?.type !== "payment_intent" ||
        !validId(id(reference ?? null))
      )
        return yield* invalidResponse(invoice.id, "default InvoicePayment");
      selected = reference;
    }
    if (!page.has_more) return selected;
    cursor = page.data.at(-1)?.id;
    if (!cursor) return yield* invalidResponse(invoice.id, "InvoicePayments cursor");
    page = undefined;
  }
});

const isInvoicePayment = Schema.is(
  Schema.Struct({
    object: Schema.Literal("invoice_payment"),
    is_default: Schema.Boolean,
    status: Schema.Literals(["open", "paid", "canceled"]),
  }),
);

const pending = { _tag: "Pending" } as const;
