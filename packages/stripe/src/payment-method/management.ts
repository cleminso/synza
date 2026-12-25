/* Open hosted card setup or select an attached card without starting collection. */
import { Data, Effect, Redacted } from "effect";
import type Stripe from "stripe";

import type { CheckoutDestinations } from "synza/provider";

import { OutcomeUnknown } from "#customer/requests.ts";
import { options, stripeError } from "#setup/protocol.ts";
import { id, invalidResponse, paymentUrl, read, validId } from "#setup/read.ts";

// @lat: [[stripe#Manage saved cards]]
export const openSetup = Effect.fnUntraced(function* (
  stripe: Stripe,
  customer: string,
  destinations: CheckoutDestinations,
) {
  const session = yield* Effect.tryPromise({
    try: () =>
      stripe.checkout.sessions.create(
        {
          mode: "setup",
          customer,
          allowed_payment_method_types: ["card"],
          success_url: destinations.successUrl,
          cancel_url: destinations.cancelUrl,
        },
        options,
      ),
    catch: (cause) => new SetupUnavailable({ cause: Redacted.make(stripeError(cause)) }),
  });
  if (
    session?.object !== "checkout.session" ||
    !validId(session.id) ||
    session.mode !== "setup" ||
    session.status !== "open" ||
    id(session.customer) !== customer
  )
    return yield* invalidResponse(customer, "setup session");
  const url = paymentUrl(session.url);
  if (!url) return yield* invalidResponse(customer, "setup url");
  return url;
});

// @lat: [[stripe#Manage saved cards]]
export const setDefault = Effect.fnUntraced(function* (
  stripe: Stripe,
  customer: string,
  paymentMethodId: string,
) {
  if (!validId(paymentMethodId)) return yield* new CardUnavailable();
  const method = yield* read(paymentMethodId, "read Customer card", () =>
    stripe.customers.retrievePaymentMethod(customer, paymentMethodId, {}, options),
  ).pipe(
    Effect.mapError((error) => {
      if (error._tag !== "StripeReadFailed") return error;
      const cause = Redacted.value(error.cause);
      return cause.statusCode === 404 && cause.code === "resource_missing"
        ? new CardUnavailable()
        : error;
    }),
  );
  if (method?.object !== "payment_method" || method.id !== paymentMethodId || !validId(method.type))
    return yield* invalidResponse(paymentMethodId, "payment_method");
  if (method.type !== "card" || id(method.customer) !== customer)
    return yield* new CardUnavailable();

  const updated = yield* Effect.tryPromise({
    try: () =>
      stripe.customers.update(
        customer,
        {
          invoice_settings: { default_payment_method: paymentMethodId },
        },
        options,
      ),
    catch: (cause) => new OutcomeUnknown({ cause: Redacted.make(stripeError(cause)) }),
  });
  if (
    updated?.object !== "customer" ||
    updated.deleted ||
    updated.id !== customer ||
    id(updated.invoice_settings?.default_payment_method) !== paymentMethodId
  )
    return yield* new OutcomeUnknown({});
});

class CardUnavailable extends Data.TaggedError("CardUnavailable") {}
class SetupUnavailable extends Data.TaggedError("SetupUnavailable")<{
  cause: Redacted.Redacted<Stripe.errors.StripeError>;
}> {}
