/* Verify that the Stripe payment matches the purchase. */
import { Array, Data, Effect, Option, Result } from "effect";
import type Stripe from "stripe";

import { authenticationAction } from "#payment-method/authentication.ts";
import type { StripeAuthenticationAction } from "#payment-method/authentication.ts";
import { id, invalidResponse, paymentUrl } from "#setup/read.ts";
import type { InvalidStripeResponse } from "#setup/read.ts";

import { findIntent, findSession, readIntent, readLineItems, sessionLinks } from "./requests.ts";
import type { Links, Payment, Resources } from "./requests.ts";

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
    const received = yield* Effect.fromResult(verifyIntent(intent, payment));
    const state = yield* Effect.fromResult(directState(intent, payment, received));
    return { sessionId: payment.sessionId, intentId: Option.some(intent.id), received, state };
  }

  const expectedIntent = Option.orElse(payment.intentId, () => incoming.intentId);
  const session = yield* findSession(client, payment, expectedIntent, known);
  const links = yield* Effect.fromResult(verifySession(session, payment, expectedIntent));
  const items = session.line_items ?? (yield* readLineItems(client, session.id));
  yield* Effect.fromResult(verifyItems(items, session.id, payment));
  const intentId = Option.getOrNull(links.intentId);
  const intent = intentId ? yield* readIntent(client, intentId, known) : undefined;
  const received = intent
    ? yield* Effect.fromResult(verifyIntent(intent, payment))
    : Option.none<bigint>();
  const state = yield* Effect.fromResult(checkoutState(session, intent));
  if (!intent && state.status === "settled" && session.payment_status === "no_payment_required")
    return { ...links, received: Option.some(0n), state };
  return { ...links, received, state };
});

type Verification<A> = Result.Result<A, PaymentMismatch | InvalidStripeResponse>;
export type StripePaymentState =
  | { readonly status: "settled" }
  | { readonly status: "pending" }
  | { readonly status: "payment_required" }
  | {
      readonly status: "interaction_required";
      readonly continuation:
        | {
            readonly _tag: "Checkout";
            readonly paymentUrl: string;
            readonly successUrl: string;
            readonly cancelUrl: string;
          }
        | { readonly _tag: "Authentication"; readonly requiredAction: StripeAuthenticationAction };
    };

function directState(
  intent: Stripe.PaymentIntent,
  payment: Payment,
  received: Option.Option<bigint>,
): Verification<StripePaymentState> {
  if (!Number.isSafeInteger(intent.amount))
    return Result.fail(invalidResponse(intent.id, "amount"));
  if (BigInt(intent.amount) !== payment.terms.amount)
    return Result.fail(mismatch(payment, "amount"));
  switch (intent.status) {
    case "succeeded":
      if (!Option.contains(received, payment.terms.amount))
        return Result.fail(mismatch(payment, "amount_received"));
      return Result.succeed({ status: "settled" });
    case "processing":
    case "requires_capture":
    case "requires_confirmation":
      return Result.succeed({ status: "pending" });
    case "requires_action": {
      if (intent.next_action?.type !== "use_stripe_sdk" || intent.client_secret == null)
        return Result.succeed({ status: "payment_required" });
      if (typeof intent.client_secret !== "string" || !intent.client_secret.trim())
        return Result.fail(invalidResponse(intent.id, "client_secret"));
      const requiredAction = authenticationAction(intent.id, intent.client_secret);
      const continuation = { _tag: "Authentication", requiredAction } as const;
      return Result.succeed({ status: "interaction_required", continuation });
    }
    case "canceled":
    case "requires_payment_method":
      return Result.succeed({ status: "payment_required" });
    default:
      return Result.fail(invalidResponse(intent.id, "PaymentIntent status"));
  }
}

// @lat: [[stripe#Verification by operation#Purchase payments]]
function verifySession(
  session: Stripe.Checkout.Session,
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
  items: Stripe.ApiList<Stripe.LineItem>,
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
    item.quantity !== 1
  ) {
    return Result.fail(mismatch(payment, "Checkout line items"));
  }
  return Result.succeed(undefined);
}

function checkoutState(
  session: Stripe.Checkout.Session,
  intent?: Stripe.PaymentIntent,
): Result.Result<StripePaymentState, InvalidStripeResponse> {
  const { status, success_url: successUrl, cancel_url: cancelUrl } = session;
  if (status === "open") {
    const url = paymentUrl(session.url);
    if (!url || !successUrl || !cancelUrl) return Result.succeed({ status: "payment_required" });
    const continuation = { _tag: "Checkout", paymentUrl: url, successUrl, cancelUrl } as const;
    return Result.succeed({ status: "interaction_required", continuation });
  }
  if (status === "expired") return Result.succeed({ status: "payment_required" });
  if (status !== "complete") return Result.fail(invalidResponse(session.id, "Checkout status"));
  if (
    session.payment_status === "paid" ||
    (session.payment_status === "no_payment_required" && session.amount_total === 0)
  ) {
    if (intent && intent.status !== "succeeded")
      return Result.fail(invalidResponse(intent.id, "PaymentIntent status"));
    return Result.succeed({ status: "settled" });
  }
  if (session.payment_status === "unpaid") {
    const failed = intent?.status === "canceled" || intent?.status === "requires_payment_method";
    return Result.succeed({ status: failed ? "payment_required" : "pending" });
  }
  return Result.fail(
    invalidResponse(
      session.id,
      session.payment_status === "no_payment_required"
        ? "amount_total (expected zero)"
        : "Checkout payment_status",
    ),
  );
}

function verifyIntent(
  intent: Stripe.PaymentIntent,
  payment: Payment,
): Verification<Option.Option<bigint>> {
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
  return Result.succeed(Option.map(Option.fromNullishOr(intent.amount_received), BigInt));
}

export class PaymentMismatch extends Data.TaggedError("PaymentMismatch")<{
  source: "stripe" | "binding";
  purchaseId: string;
  field: string;
  count?: number;
}> {}

const mismatch = ({ terms }: Payment, field: string) =>
  new PaymentMismatch({ source: "stripe", purchaseId: terms.purchaseId, field });
