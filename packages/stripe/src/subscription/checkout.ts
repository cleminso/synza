/* Verify Session ownership and terms separately from the linked Subscription. */
import { Data, Effect, Result } from "effect";
import type Stripe from "stripe";

import { id, invalidResponse, paymentUrl, validId, validPage } from "#setup/read.ts";
import type { InvalidStripeResponse } from "#setup/read.ts";

import { findCheckout, readCheckout, readSubscription } from "./requests.ts";
import { verifyAppliedTerms } from "./verification.ts";
import type { StartBinding, AppliedTerms } from "./verification.ts";

// @lat: [[stripe#Verification by operation]]
export const verifySession = Effect.fnUntraced(function* (
  client: Stripe,
  original: StartBinding,
  eventInvoiceId?: string,
) {
  const { terms, binding, stripeCustomerId, stripePriceId } = original;
  const { subscriptionId, currency } = terms;
  const sessionId =
    binding.stripeCheckoutSessionId ??
    (yield* findCheckout(client, stripeCustomerId, subscriptionId));
  const session = yield* readCheckout(client, sessionId);
  const mismatch = (field: string) => new CheckoutMismatch({ subscriptionId, sessionId, field });
  if (
    binding.paymentRoute !== "checkout" ||
    session.mode !== "subscription" ||
    id(session.customer) !== stripeCustomerId ||
    session.currency !== currency ||
    ((!binding.stripeCheckoutSessionId || session.client_reference_id != null) &&
      session.client_reference_id !== subscriptionId)
  )
    return yield* mismatch("Session ownership or selection");
  const items = session.line_items;
  if (!items || !validPage(items)) return yield* invalidResponse(sessionId, "line_items");
  const [line] = items.data;
  if (
    items.has_more ||
    items.data.length !== 1 ||
    line?.quantity !== 1 ||
    line.price?.id !== stripePriceId ||
    line.price.currency !== currency ||
    line.currency !== currency
  )
    return yield* mismatch("line items");
  const stripeSubscriptionId = id(session.subscription);
  const stripeInvoiceId = id(session.invoice);
  if (
    (eventInvoiceId !== undefined && eventInvoiceId !== stripeInvoiceId) ||
    (binding.stripeSubscriptionId && stripeSubscriptionId !== binding.stripeSubscriptionId) ||
    (binding.stripeInvoiceId && stripeInvoiceId !== binding.stripeInvoiceId) ||
    (session.invoice !== null && !validId(stripeInvoiceId))
  )
    return yield* mismatch("Session links");

  return { sessionId, session, stripeSubscriptionId, stripeInvoiceId };
});

export const linkedTerms = Effect.fnUntraced(function* (
  client: Stripe,
  original: StartBinding,
  session: Stripe.Checkout.Session,
  subscriptionId: string | null,
) {
  if (session.subscription === null && session.status !== "complete" && session.invoice === null)
    return null;
  if (!validId(subscriptionId)) return yield* invalidResponse(session.id, "linked Subscription");
  const subscription = yield* readSubscription(client, subscriptionId);
  return yield* Effect.fromResult(verifyAppliedTerms(original, subscription));
});

export type CheckoutSettlement =
  | { readonly _tag: "Terminal"; readonly reason: "canceled" | "expired" }
  | { readonly _tag: "Unpaid" }
  | { readonly _tag: "Paid"; readonly applied: boolean; readonly accessEndsAt: Date | null }
  | {
      readonly _tag: "Checkout";
      readonly paymentUrl: string;
      readonly successUrl: string;
      readonly cancelUrl: string;
    };

// @lat: [[subscription#Pending payments and unknown outcomes]]
export function settlement(
  session: Stripe.Checkout.Session,
  terms: AppliedTerms | null,
): Result.Result<CheckoutSettlement, CheckoutPaymentRequired | InvalidStripeResponse> {
  const { status, payment_status: payment } = session;
  const invalid = () => Result.fail(invalidResponse(session.id, "Checkout settlement"));
  if (payment !== "paid" && payment !== "no_payment_required" && payment !== "unpaid")
    return invalid();
  if (status === "complete" && terms) {
    if (terms.status === "canceled" || terms.status === "incomplete_expired") {
      const reason = terms.status === "canceled" ? ("canceled" as const) : ("expired" as const);
      return Result.succeed({ _tag: "Terminal", reason } as const);
    }
    if (payment === "unpaid") return Result.succeed({ _tag: "Unpaid" } as const);
    return Result.succeed({
      _tag: "Paid",
      applied: terms.status === "active",
      accessEndsAt: terms.accessEndsAt,
    } as const);
  }
  if (terms || payment !== "unpaid") return invalid();
  if (status === "expired")
    return Result.succeed({
      _tag: "Terminal",
      reason: "expired",
    } as const);
  if (status !== "open") return invalid();
  const url = paymentUrl(session.url);
  if (!url || !session.success_url || !session.cancel_url)
    return Result.fail(new CheckoutPaymentRequired({ sessionId: session.id }));
  return Result.succeed({
    _tag: "Checkout",
    paymentUrl: url,
    successUrl: session.success_url,
    cancelUrl: session.cancel_url,
  } as const);
}

export class CheckoutMismatch extends Data.TaggedError("CheckoutMismatch")<{
  subscriptionId: string;
  sessionId: string;
  field: string;
}> {}
class CheckoutPaymentRequired extends Data.TaggedError("PaymentRequired")<{ sessionId: string }> {}
