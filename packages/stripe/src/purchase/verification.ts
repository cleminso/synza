/* Verify that the Stripe payment matches the purchase. */
import { Array, Data, Effect, Option, Result } from "effect";
import type Stripe from "stripe";

import { authenticationAction } from "#payment-method/authentication.ts";
import { id, invalidResponse, paymentUrl } from "#setup/read.ts";
import type { InvalidStripeResponse } from "#setup/read.ts";

import { findIntent, findSession, readLineItems, sessionLinks } from "./requests.ts";
import type { Intent, Session, Links, Payment, Resources } from "./requests.ts";

// @lat: [[stripe#Verification by operation#Purchase payments]]
export const observe = Effect.fnUntraced(function* (
  client: Stripe,
  payment: Payment & Links,
  incoming: Links,
  known?: Resources,
) {
  if (payment.route === "direct") {
    if (Option.isSome(payment.sessionId)) return yield* mismatch(payment, "direct payment route");
    const intent = yield* findIntent(client, payment, known);
    const state = yield* Effect.fromResult(directState(intent, payment));
    return { sessionId: payment.sessionId, intentId: Option.some(intent.id), state };
  }

  const expectedIntent = Option.orElse(payment.intentId, () => incoming.intentId);
  const session = yield* findSession(client, payment, expectedIntent, known);
  const links = yield* Effect.fromResult(verifySession(session, payment, expectedIntent));
  const signedItems = known?.signedItems;
  if (signedItems && session.line_items)
    yield* Effect.fromResult(verifyItems(signedItems, session.id, payment));
  const items = session.line_items ?? signedItems ?? (yield* readLineItems(client, session.id));
  const state = yield* Effect.fromResult(checkoutState(session, items, payment, known?.intent));
  if (known?.signedIntent) {
    yield* Effect.fromResult(verifyIntent(known.signedIntent, payment));
    if (state.status === "settled" && known.signedIntent.status === "canceled")
      return yield* invalidResponse(known.signedIntent.id, "PaymentIntent status");
  }
  return { ...links, state };
});

type Verification<A> = Result.Result<A, PaymentMismatch | InvalidStripeResponse>;

function directState(intent: Intent, payment: Payment) {
  return Result.gen(function* () {
    yield* verifyIntent(intent, payment);
    if (!Number.isSafeInteger(intent.amount))
      return yield* Result.fail(invalidResponse(intent.id, "amount"));
    if (BigInt(intent.amount) !== payment.terms.amount)
      return yield* Result.fail(mismatch(payment, "amount"));
    switch (intent.status) {
      case "succeeded":
        if (intent.amount_received !== intent.amount)
          return yield* Result.fail(mismatch(payment, "amount_received"));
        return { status: "settled" } as const;
      case "processing":
      case "requires_capture":
      case "requires_confirmation":
        return { status: "pending" } as const;
      case "requires_action": {
        if (intent.next_action?.type !== "use_stripe_sdk" || intent.client_secret == null)
          return { status: "payment_required" } as const;
        if (typeof intent.client_secret !== "string" || !intent.client_secret.trim())
          return yield* Result.fail(invalidResponse(intent.id, "client_secret"));
        const requiredAction = authenticationAction(intent.id, intent.client_secret);
        const continuation = { _tag: "Authentication", requiredAction } as const;
        return { status: "interaction_required", continuation } as const;
      }
      case "canceled":
      case "requires_payment_method":
        return { status: "payment_required" } as const;
      default:
        return yield* Result.fail(invalidResponse(intent.id, "PaymentIntent status"));
    }
  });
}

// @lat: [[stripe#Verification by operation#Purchase payments]]
function verifySession(
  session: Session,
  payment: Payment,
  expectedIntent: Option.Option<string>,
): Verification<Links> {
  const { purchaseId, currency } = payment.terms;
  if (!session.id) return Result.fail(invalidResponse(purchaseId, "Checkout Session ID"));
  if (session.object !== "checkout.session")
    return Result.fail(mismatch(payment, "Checkout object"));
  if (session.mode !== "payment") return Result.fail(mismatch(payment, "Checkout mode"));
  if (id(session.customer) !== payment.customerRef)
    return Result.fail(mismatch(payment, "Checkout customer"));
  if (session.currency !== currency) return Result.fail(mismatch(payment, "Checkout currency"));
  if (session.client_reference_id != null && session.client_reference_id !== purchaseId)
    return Result.fail(mismatch(payment, "Checkout purchase reference"));
  const links = sessionLinks(session);
  if (Result.isFailure(links)) return links;
  if (
    Option.isSome(expectedIntent) &&
    !Option.contains(links.success.intentId, expectedIntent.value)
  )
    return Result.fail(mismatch(payment, "Checkout PaymentIntent"));
  return links;
}

function verifyItems(
  items: NonNullable<Session["line_items"]>,
  sessionId: string,
  payment: Payment & { readonly route: "checkout" },
): Verification<void> {
  if (!Array.isArray(items?.data))
    return Result.fail(invalidResponse(sessionId, "Checkout line items"));
  const [item] = items.data;
  if (
    items.has_more !== false ||
    items.data.length !== 1 ||
    item?.price?.id !== payment.priceId ||
    item.price.currency !== payment.terms.currency ||
    item.currency !== payment.terms.currency ||
    item.quantity !== Number(payment.terms.quantity)
  ) {
    return Result.fail(mismatch(payment, "Checkout line items"));
  }
  return Result.succeed(undefined);
}

function checkoutState(
  session: Session,
  items: NonNullable<Session["line_items"]>,
  payment: Payment & { readonly route: "checkout" },
  known?: Intent,
) {
  return Result.gen(function* () {
    yield* verifyItems(items, session.id, payment);
    const { status } = session;
    const settled =
      status === "complete" &&
      (session.payment_status === "paid" ||
        (session.payment_status === "no_payment_required" && session.amount_total === 0));
    const expanded = typeof session.payment_intent === "object" ? session.payment_intent : null;
    // Report malformed Session evidence before errors from a separate Intent read.
    const first = expanded ?? known;
    if (first) yield* verifyIntent(first, payment, settled);
    if (status !== "open" && status !== "expired" && status !== "complete")
      return yield* Result.fail(invalidResponse(session.id, "Checkout status"));
    if (status === "complete" && !settled && session.payment_status !== "unpaid")
      return yield* Result.fail(
        invalidResponse(
          session.id,
          session.payment_status === "no_payment_required"
            ? "amount_total (expected zero)"
            : "Checkout payment_status",
        ),
      );
    if (expanded && known) yield* verifyIntent(known, payment, settled);
    if (settled) return { status: "settled" } as const;
    if (status === "open") {
      const { success_url: successUrl, cancel_url: cancelUrl } = session;
      const url = paymentUrl(session.url);
      if (!url || !successUrl || !cancelUrl) return { status: "payment_required" } as const;
      const continuation = { _tag: "Checkout", paymentUrl: url, successUrl, cancelUrl } as const;
      return { status: "interaction_required", continuation } as const;
    }
    if (status === "expired") return { status: "payment_required" } as const;
    const intent = known ?? expanded;
    const failed = intent?.status === "canceled" || intent?.status === "requires_payment_method";
    return { status: failed ? "payment_required" : "pending" } as const;
  });
}

function verifyIntent(
  intent: Intent | NonNullable<Resources["signedIntent"]>,
  payment: Payment,
  settledCheckout = false,
): Verification<void> {
  const reference = intent.metadata?.synza_purchase_id;
  if (intent.object !== "payment_intent" || !intent.id)
    return Result.fail(mismatch(payment, "PaymentIntent identity"));
  if (id(intent.customer) !== payment.customerRef)
    return Result.fail(mismatch(payment, "PaymentIntent customer"));
  if (intent.currency !== payment.terms.currency)
    return Result.fail(mismatch(payment, "PaymentIntent currency"));
  if (reference != null && reference !== payment.terms.purchaseId)
    return Result.fail(mismatch(payment, "PaymentIntent purchase reference"));
  if (
    intent.amount_received != null &&
    (!Number.isSafeInteger(intent.amount_received) || intent.amount_received < 0)
  )
    return Result.fail(invalidResponse(intent.id, "amount_received"));
  if (settledCheckout && intent.status !== "succeeded")
    return Result.fail(invalidResponse(intent.id, "PaymentIntent status"));
  return Result.succeed(undefined);
}

export class PaymentMismatch extends Data.TaggedError("PaymentMismatch")<{
  source: "stripe" | "binding";
  cause?: InvalidStripeResponse;
  purchaseId: string;
  field: string;
  count?: number;
}> {}

const mismatch = ({ terms }: Payment, field: string) =>
  new PaymentMismatch({ source: "stripe", purchaseId: terms.purchaseId, field });
