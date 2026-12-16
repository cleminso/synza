/* Bind one Start route and return dispatch permission only to the binding creator. */
import { Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { MappingConflict } from "synza/provider";
import type { CheckoutDestinations, StartTerms, SubscriptionProvider } from "synza/provider";

import { customerMapping, ensureCustomerLink } from "#customer/provider.ts";
import type {
  SynzaCustomer,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";
import type { StripeAuthenticationAction } from "#payment-method/authentication.ts";
import { paymentRoute } from "#payment-method/route.ts";
import type { DispatchRoute } from "#payment-method/route.ts";
import type { StripeContext } from "#setup/context.ts";

import { recurringPrice, StartBindingConflict } from "./binding.ts";
import type { BindingTables } from "./binding.ts";
import { checkoutPayments } from "./checkoutPayments.ts";
import { CurrencyConflict, checkCurrency } from "./currency.ts";
import { directPayments } from "./direct.ts";

export function subscriptionProvider(ctx: StripeContext) {
  const { db, tables, stripe } = ctx;
  const { continueDirect, dispatchDirect } = directPayments(db, tables, stripe);
  const { continueCheckout, dispatchCheckout } = checkoutPayments(db, tables, stripe);

  // @lat: [[stripe#Payment route selection]]
  const prepareRoute = Effect.fnUntraced(function* (
    customer: SynzaCustomer,
    terms: StartTerms,
    forceCheckout: boolean,
    destinations: Option.Option<CheckoutDestinations>,
  ) {
    const stripeCustomerId = yield* ensureCustomerLink(db, tables, stripe, customer);
    yield* checkCurrency(stripe, stripeCustomerId, terms.currency);
    const route = yield* paymentRoute(stripe, stripeCustomerId, forceCheckout, destinations);
    return Option.map(
      route,
      (selected) => (tx: JazzTransaction) =>
        Effect.map(
          bindPaymentRoute(tables, tx, terms, selected),
          (payment) =>
            ({
              _tag: "Dispatch",
              subscriptionId: payment.subscriptionId,
              route: payment.route,
              send:
                payment.route === "checkout" ? dispatchCheckout(payment) : dispatchDirect(payment),
            }) as const,
        ),
    );
  });

  // Inference from recheck alone drops dispatch and provider read failures.
  type Payment = ReturnType<
    | typeof dispatchDirect
    | typeof dispatchCheckout
    | typeof continueDirect
    | typeof continueCheckout
  >;
  type Verified = Extract<Effect.Success<Payment>, { _tag: "Verified" }>;
  type PaymentError = Effect.Error<Payment | ReturnType<Verified["recheck"]>>;
  type ReadError = Effect.Error<ReturnType<typeof boundRoute>>;
  type PrepareError = Effect.Error<ReturnType<typeof prepareRoute | typeof bindPaymentRoute>>;
  const provider: SubscriptionProvider<
    StripeAuthenticationAction,
    PaymentError,
    ReadError,
    PrepareError
  > = {
    boundRoute: (tx, customerId, subscriptionId) =>
      boundRoute(tx, tables, customerId, subscriptionId),
    prepareRoute,
    continuePayment: (route, subscriptionId) =>
      route === "direct" ? continueDirect(subscriptionId) : continueCheckout(subscriptionId),
  };
  return provider;
}

// @lat: [[subscription#Pending payments and unknown outcomes]]
const boundRoute = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: BindingTables,
  customerId: string,
  subscriptionId: string,
) {
  const rows = yield* tx.all(
    tables.synza_stripe_subscription.where({ pendingSubscriptionId: subscriptionId }),
  );
  if (!rows.length) return Option.none<"direct" | "checkout">();
  const owner = yield* customerMapping(tx, tables, customerId);
  if (
    rows.length !== 1 ||
    !owner.stripeCustomerId ||
    owner.mappingId !== rows[0].stripeCustomerMappingId
  )
    return yield* new StartBindingConflict({ subscriptionId });
  return Option.some(rows[0].paymentRoute);
});

// @lat: [[stripe#Remote execution and local acceptance]]
const bindPaymentRoute = Effect.fnUntraced(function* (
  tables: BindingTables,
  tx: JazzTransaction,
  target: StartTerms,
  route: DispatchRoute,
) {
  const { stripeCustomerId } = route;
  const { subscriptionId, planVersionId, customerId, currency } = target;
  const owner = yield* customerMapping(tx, tables, customerId);
  if (!owner.mappingId || owner.stripeCustomerId !== stripeCustomerId)
    return yield* new StartBindingConflict({ subscriptionId });
  const stripeCustomerMappingId = owner.mappingId;
  yield* checkBoundCurrency(tx, tables, stripeCustomerMappingId, stripeCustomerId, currency);
  const selectedPrice = yield* recurringPrice(tx, tables, target);
  const price = yield* Effect.fromOption(
    selectedPrice,
    () => new MappingConflict({ planVersionId, field: "selected cycle" }),
  );
  yield* tx.insert(tables.synza_stripe_subscription, {
    stripeCustomerMappingId,
    pendingSubscriptionId: subscriptionId,
    paymentRoute: route.route,
  });
  return { ...route, subscriptionId, stripePriceId: price.stripePriceId };
});

// @lat: [[subscription#Change currency]]
// Unprepared selections cannot reserve a currency against each other.
const checkBoundCurrency = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: BindingTables,
  stripeCustomerMappingId: string,
  stripeCustomerId: string,
  currency: Currency,
) {
  const bindings = yield* tx.all(
    tables.synza_stripe_subscription.where({ stripeCustomerMappingId }).include({
      pendingSubscription: { planVersion: true },
      currentAssignment: { planVersion: true },
    }),
  );
  for (const row of bindings) {
    if (
      (row.pendingSubscriptionId &&
        row.pendingSubscription?.phase !== "closed" &&
        row.pendingSubscription?.planVersion?.priceCurrency !== currency) ||
      (row.currentAssignmentId &&
        !row.currentAssignment?.endedAt &&
        row.currentAssignment?.planVersion?.priceCurrency !== currency)
    )
      return yield* new CurrencyConflict({ stripeCustomerId, currency });
  }
});
