/* Select the local card or Checkout for a new Purchase. */
import { Effect, Option, Redacted, Result } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import Stripe from "stripe";

import { billingTransaction } from "synza/provider";
import type { CheckoutDestinations, PurchaseTerms, PaymentRoute } from "synza/provider";

import { customerMapping, stripeCustomerOwner, synchronizeAndBind } from "#customer/provider.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { StripeContext } from "#setup/context.ts";
import { options, stripeError } from "#setup/protocol.ts";
import { id, invalidResponse, read, validPage } from "#setup/read.ts";

import { defaultCard, PaymentMethodConflict } from "./methods.ts";

export type RouteFailure = Effect.Error<
  ReturnType<typeof paymentRoute | typeof prepared | typeof synchronizeAndBind>
>;

// @lat: [[stripe#Payment route selection]]
export const paymentRoute = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  { db, tables, stripe }: StripeContext,
  customer: SynzaCustomer,
  interaction: PurchaseTerms["interaction"],
  destinations: Option.Option<CheckoutDestinations>,
  previous: PaymentRoute | undefined,
) {
  const { stripeCustomerId: customerRef } = yield* customerMapping(tx, tables, customer.id);
  if (!customerRef)
    return {
      prerequisite: Effect.as(synchronizeAndBind(db, tables, stripe, customer, null), undefined),
    };
  if (interaction !== "hosted") {
    const cardId = yield* defaultCard(tx, tables, customer.id);
    if (previous && previous.route !== "checkout") {
      if (previous.customerRef !== customerRef || previous.methodId !== cardId)
        return yield* new PaymentMethodConflict();
      return previous;
    }
    if (interaction === "unattended") {
      if (!cardId) return { route: "unavailable", customerRef } as const;
      return {
        prerequisite: Effect.map(prepared(stripe, customerRef, cardId), (ready): PaymentRoute => ({
          route: ready ? "direct" : "unavailable",
          customerRef,
          methodId: cardId,
        })),
      };
    }
    if (cardId) return { route: "direct", customerRef, methodId: cardId } as const;
  }
  if (Option.isSome(destinations))
    return { route: "checkout", customerRef, ...destinations.value } as const;
});

// @lat: [[stripe#Payment route selection]]
// Only positive evidence for this Customer and card permits off-session confirmation.
const prepared = Effect.fnUntraced(function* (stripe: Stripe, customer: string, cardId: string) {
  const setups = yield* read(cardId, "read card preparation", () =>
    stripe.setupIntents.list({ customer, payment_method: cardId, limit: 100 }, options),
  );
  if (!validPage(setups)) return yield* invalidResponse(cardId, "SetupIntents");
  if (
    setups.data.some(
      (item) =>
        item.object === "setup_intent" &&
        item.status === "succeeded" &&
        item.usage === "off_session" &&
        id(item.customer) === customer &&
        id(item.payment_method) === cardId,
    )
  )
    return true;
  const payments = yield* read(cardId, "read future use", () =>
    stripe.paymentIntents.list({ customer, limit: 100 }, options),
  );
  if (!validPage(payments)) return yield* invalidResponse(cardId, "PaymentIntents");
  return payments.data.some(
    (item) =>
      item.object === "payment_intent" &&
      item.status === "succeeded" &&
      item.setup_future_usage === "off_session" &&
      id(item.customer) === customer &&
      id(item.payment_method) === cardId,
  );
});

// @lat: [[stripe#Payment route selection]]
export const checkRejectedCard = Effect.fnUntraced(function* (
  { db, tables, stripe }: StripeContext,
  { customerRef, methodId: cardId }: Extract<PaymentRoute, { route: "direct" }>,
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
