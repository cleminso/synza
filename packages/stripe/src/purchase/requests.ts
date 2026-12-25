/* Create an authorized payment or retrieve a known Stripe resource. */
import { Data, Effect, Redacted } from "effect";
import Stripe from "stripe";

import type { PaymentRoute, PurchaseTerms } from "synza/provider";

import { options, stripeError } from "#setup/protocol.ts";
import { read, validId } from "#setup/read.ts";

// @lat: [[stripe#Operation identity and correlation]]
export const createPayment = Effect.fnUntraced(function* (
  stripe: Stripe,
  terms: PurchaseTerms,
  route: Route,
  stripePriceId: string,
) {
  const { purchaseId, totalAmountCents, currency, quantity, interaction } = terms;
  const metadata = { synza_purchase_id: purchaseId };
  const request = { ...options, idempotencyKey: `purchase:${purchaseId}` };
  const unknown = (cause: unknown) =>
    new PaymentDispatchUnknown({ purchaseId, cause: Redacted.make(stripeError(cause)) });
  if (route.route === "hosted") {
    const session = yield* Effect.tryPromise({
      try: () =>
        stripe.checkout.sessions.create(
          {
            customer: route.providerCustomerId,
            mode: "payment",
            client_reference_id: purchaseId,
            line_items: [{ price: stripePriceId, quantity: Number(quantity) }],
            payment_intent_data: { metadata },
            success_url: route.successUrl,
            cancel_url: route.cancelUrl,
            expand: ["line_items"],
          },
          request,
        ),
      catch: unknown,
    });
    if (session?.object !== "checkout.session" || !validId(session.id))
      return yield* new PaymentDispatchUnknown({ purchaseId });
    return { session };
  }

  // @lat: [[stripe#Payment route selection]]
  const intent = yield* Effect.tryPromise({
    try: () =>
      stripe.paymentIntents
        .create(
          {
            customer: route.providerCustomerId,
            metadata,
            amount: Number(totalAmountCents),
            currency,
            payment_method: route.providerPaymentMethodId,
            confirm: true,
            ...(interaction === "unattended" ? { off_session: true } : { use_stripe_sdk: true }),
            automatic_payment_methods: { enabled: true, allow_redirects: "never" },
          },
          request,
        )
        .catch((error: unknown) => {
          if (error instanceof Stripe.errors.StripeCardError && error.payment_intent)
            return error.payment_intent;
          throw error;
        }),
    catch: unknown,
  });
  if (intent?.object !== "payment_intent" || !validId(intent.id))
    return yield* new PaymentDispatchUnknown({ purchaseId });
  return { intent };
});

export function retrieveIntent(client: Stripe, intentId: string) {
  return read(intentId, "paymentIntents.retrieve", () =>
    client.paymentIntents.retrieve(intentId, {}, options),
  );
}

export function retrieveSession(client: Stripe, sessionId: string) {
  return read(sessionId, "checkout.sessions.retrieve", () =>
    client.checkout.sessions.retrieve(sessionId, { expand: ["line_items"] }, options),
  );
}

export function retrieveItems(client: Stripe, sessionId: string) {
  return read(sessionId, "listLineItems", () =>
    client.checkout.sessions.listLineItems(sessionId, { limit: 2 }, options),
  );
}

type Route = Exclude<PaymentRoute, { route: "unavailable" }>;

class PaymentDispatchUnknown extends Data.TaggedError("PaymentDispatchUnknown")<{
  purchaseId: string;
  cause?: Redacted.Redacted<Stripe.errors.StripeError>;
}> {}
