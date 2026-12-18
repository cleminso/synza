/* Select the local card or Checkout for a new Purchase or Subscription Start. */
import { Effect, Option, Redacted, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import Stripe from "stripe";

import { billingTransaction } from "synza/provider";
import type { CheckoutDestinations, PaymentRoute } from "synza/provider";

import { ensureCustomerLink, stripeCustomerOwner } from "#customer/provider.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { StripeContext } from "#setup/context.ts";
import { options, stripeError } from "#setup/protocol.ts";

import { defaultCard, PaymentMethodConflict } from "./methods.ts";

// @lat: [[stripe#Payment route selection]]
export const paymentRoute = Effect.fnUntraced(function* (
  { db, tables, stripe }: StripeContext,
  customer: SynzaCustomer,
  forceCheckout: boolean,
  destinations: Option.Option<CheckoutDestinations>,
) {
  const customerRef = yield* ensureCustomerLink(db, tables, stripe, customer);
  if (!forceCheckout) {
    const cardId = yield* defaultCard(db, tables, customer.id);
    if (cardId) return Option.some<PaymentRoute>({ route: "direct", customerRef, cardId });
  }
  return Option.map(destinations, (urls): PaymentRoute => ({
    route: "checkout",
    customerRef,
    ...urls,
  }));
});

// @lat: [[stripe#Payment route selection]]
export const checkRoute = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeContext["tables"],
  customerId: string,
  route: PaymentRoute,
) {
  if (route.route === "direct" && (yield* defaultCard(tx, tables, customerId)) !== route.cardId)
    return yield* new PaymentMethodConflict();
});

// @lat: [[stripe#Payment route selection]]
export const checkRejectedCard = Effect.fnUntraced(function* (
  { db, tables, stripe }: StripeContext,
  { customerRef, cardId }: Extract<PaymentRoute, { route: "direct" }>,
  cause: Redacted.Redacted<Stripe.errors.StripeError> | undefined,
) {
  if (!cause) return;
  const rejection = Redacted.value(cause);
  if (
    !(rejection instanceof Stripe.errors.StripeInvalidRequestError) ||
    (rejection.param &&
      rejection.param !== "payment_method" &&
      rejection.param !== "default_payment_method")
  )
    return;

  const result = yield* Effect.tryPromise({
    try: () => stripe.customers.retrievePaymentMethod(customerRef, cardId, {}, options),
    catch: stripeError,
  }).pipe(Effect.result);
  if (Result.isSuccess(result)) return;
  const error = result.failure;
  if (
    error.statusCode !== 404 ||
    error.code !== "resource_missing" ||
    (error.param !== "id" && error.param !== "payment_method")
  )
    return;
  // Cleanup cannot replace the original dispatch failure or authorize another charge.
  yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const owner = yield* stripeCustomerOwner(tx, tables, customerRef);
      if (Option.isNone(owner)) return;
      const methods = tables.synza_stripe_payment_method;
      const current = yield* tx.one(
        methods.where({
          customerId: owner.value.customerId,
          stripePaymentMethodId: cardId,
          isDefault: true,
        }),
      );
      if (Option.isNone(current)) return;
      yield* tx.update(methods, current.value.id, { isDefault: false });
    }),
  ).pipe(Effect.ignore);
});
