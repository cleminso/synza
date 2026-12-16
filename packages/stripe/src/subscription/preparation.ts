/* Bind one Start route and return dispatch permission only to the binding creator. */
import { Data, Effect, Option, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { MappingConflict } from "synza/plugin";

import { readMappings } from "#catalog/provider.ts";
import { customerMapping, ensureCustomerLink } from "#customer/provider.ts";
import type { SyncTables } from "#customer/provider.ts";
import type {
  SynzaCustomer,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";
import { paymentRoute } from "#payment-method/route.ts";
import type { DispatchRoute } from "#payment-method/route.ts";
import { options } from "#setup/protocol.ts";
import { id, invalidResponse, read, validPage } from "#setup/read.ts";

import { recurringPrice, StartBindingConflict } from "./binding.ts";
import type { BindingTables, RecurringPrice } from "./binding.ts";
import { checkoutPayments } from "./checkout.ts";
import { directPayments } from "./direct.ts";
import { SubscriptionStatus } from "./verification.ts";

export function subscriptionProvider(
  db: JazzDb,
  tables: BindingTables & SyncTables,
  client: Stripe,
) {
  const { dispatchDirect, continueDirect } = directPayments(db, tables, client);
  const { dispatchCheckout, continueCheckout } = checkoutPayments(db, tables, client);
  const mappings = (tx: JazzTransaction, planVersionId: string) =>
    readMappings(tx, tables, planVersionId);

  // @lat: [[subscription#Pending payments and unknown outcomes]]
  const binding = Effect.fnUntraced(function* (
    tx: JazzTransaction,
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

  // @lat: [[stripe#Payment route selection]]
  const prepare = Effect.fnUntraced(function* (
    customer: SynzaCustomer,
    currency: Currency,
    forceCheckout: boolean,
    destinations: Option.Option<{ readonly successUrl: string; readonly cancelUrl: string }>,
  ) {
    const stripeCustomerId = yield* ensureCustomerLink(db, tables, client, customer);
    yield* checkCurrency(client, stripeCustomerId, currency);
    const selected = yield* paymentRoute(client, stripeCustomerId, forceCheckout, destinations);
    return Option.map(
      selected,
      (route) =>
        (tx: JazzTransaction, target: RecurringPrice & { readonly subscriptionId: string }) =>
          bindPaymentRoute(tx, target, customer.id, currency, route),
    );
  });

  const bindPaymentRoute = Effect.fnUntraced(function* (
    tx: JazzTransaction,
    target: RecurringPrice & { readonly subscriptionId: string },
    customerId: string,
    currency: Currency,
    route: DispatchRoute,
  ) {
    const { stripeCustomerId } = route;
    const { subscriptionId, planVersionId } = target;
    const owner = yield* customerMapping(tx, tables, customerId);
    if (!owner.mappingId || owner.stripeCustomerId !== stripeCustomerId)
      return yield* new StartBindingConflict({ subscriptionId });
    const stripeCustomerMappingId = owner.mappingId;
    yield* checkBoundCurrency(tx, stripeCustomerMappingId, stripeCustomerId, currency);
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
    const stripePriceId = price.stripePriceId;
    const send = Effect.gen(function* () {
      if (route.route === "checkout")
        return yield* dispatchCheckout({ subscriptionId, stripePriceId, ...route });
      return yield* dispatchDirect({ subscriptionId, stripePriceId, ...route });
    });
    return {
      _tag: "Dispatch",
      subscriptionId,
      route: route.route,
      send,
    } as const;
  });

  // @lat: [[subscription#Change currency]]
  // Unprepared selections cannot reserve a currency against each other.
  const checkBoundCurrency = Effect.fnUntraced(function* (
    tx: JazzTransaction,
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
  const continueStart = Effect.fnUntraced(function* (
    subscriptionId: string,
    route: "direct" | "checkout",
  ) {
    if (route === "direct") return yield* continueDirect(subscriptionId);
    return yield* continueCheckout(subscriptionId);
  });
  return { mappings, binding, prepare, continueStart };
}

// @lat: [[stripe#Currency changes]]
const checkCurrency = Effect.fnUntraced(function* (
  client: Stripe,
  stripeCustomerId: string,
  currency: Currency,
) {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    const page = yield* read(stripeCustomerId, "list subscriptions", () =>
      client.subscriptions.list(
        {
          customer: stripeCustomerId,
          status: "all",
          limit: 100,
          ...(cursor ? { starting_after: cursor } : {}),
        },
        options,
      ),
    );
    if (!validPage(page)) return yield* invalidResponse(stripeCustomerId, "subscriptions");
    for (const item of page.data) {
      if (!isSubscription(item) || id(item.customer) !== stripeCustomerId)
        return yield* invalidResponse(stripeCustomerId, "Subscription currency check");
      if (
        item.status !== "canceled" &&
        item.status !== "incomplete_expired" &&
        item.currency !== currency
      )
        return yield* new CurrencyConflict({ stripeCustomerId, currency });
    }
    if (!page.has_more) return;
    cursor = page.data.at(-1)?.id;
    if (!cursor || cursors.has(cursor))
      return yield* invalidResponse(stripeCustomerId, "subscription pagination");
    cursors.add(cursor);
  }
});

const isSubscription = Schema.is(
  Schema.Struct({
    object: Schema.Literal("subscription"),
    id: Schema.NonEmptyString.check(Schema.isTrimmed()),
    status: SubscriptionStatus,
    currency: Schema.String.check(Schema.isPattern(/^[a-z]{3}$/u)),
  }),
);

class CurrencyConflict extends Data.TaggedError("CurrencyConflict")<{
  stripeCustomerId: string;
  currency: Currency;
}> {}
