/* Select Direct or Checkout for a purchase or paid Subscription Start. */
import { Effect, Option, Schema } from "effect";
import type Stripe from "stripe";

import type { CheckoutDestinations, PaymentRoute } from "synza/provider";

import { options } from "#setup/protocol.ts";
import { id as resourceId, invalidResponse, read } from "#setup/read.ts";

// @lat: [[stripe#Payment route selection]]
export const paymentRoute = Effect.fnUntraced(function* (
  client: Stripe,
  stripeCustomerId: string,
  forceCheckout: boolean,
  destinations: Option.Option<CheckoutDestinations>,
) {
  if (!forceCheckout) {
    const card = yield* defaultCard(client, stripeCustomerId);
    if (Option.isSome(card))
      return Option.some<PaymentRoute>({
        route: "direct",
        customerRef: stripeCustomerId,
        cardId: card.value,
      });
  }
  return Option.map(destinations, (urls): PaymentRoute => ({
    route: "checkout",
    customerRef: stripeCustomerId,
    ...urls,
  }));
});

const defaultCard = Effect.fnUntraced(function* (client: Stripe, customer: string) {
  const result = yield* read(customer, "default card read", () =>
    client.customers.retrieve(
      customer,
      { expand: ["invoice_settings.default_payment_method"] },
      options,
    ),
  );
  if (result?.object !== "customer" || result.deleted || result.id !== customer) {
    return yield* invalidResponse(customer, "Customer identity");
  }
  const method = result.invoice_settings?.default_payment_method;
  if (method === null) return Option.none<string>();
  if (
    typeof method === "string" ||
    !isPaymentMethod(method) ||
    resourceId(method.customer) !== customer
  ) {
    return yield* invalidResponse(customer, "invoice_settings.default_payment_method");
  }
  return method.type === "card" ? Option.some(method.id) : Option.none<string>();
});

const identifier = Schema.NonEmptyString.check(Schema.isTrimmed());
const isPaymentMethod = Schema.is(
  Schema.Struct({ object: Schema.Literal("payment_method"), id: identifier, type: identifier }),
);
