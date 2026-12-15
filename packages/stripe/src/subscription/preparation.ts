/* Bind one Start route and return dispatch permission only to the binding creator. */
import { Array as Arr, Data, Effect, Option, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { MappingConflict } from "synza/plugin";

import { readMappings, validatedMappings } from "#catalog/provider.ts";
import { customerMapping, ensureCustomerLink } from "#customer/provider.ts";
import type { SyncTables } from "#customer/provider.ts";
import type {
  app,
  SynzaCustomer,
  SynzaPlanVersionPriceCurrency as Currency,
} from "#jazz/bindings/jazz.generated.ts";
import { paymentRoute } from "#payment-method/route.ts";
import { options } from "#setup/protocol.ts";
import { id, invalidResponse, read } from "#setup/read.ts";

export function subscriptionProvider(db: JazzDb, tables: Tables, client: Stripe) {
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
    return Option.map(selected, (route) =>
      Effect.fnUntraced(function* (tx: JazzTransaction, target: Target) {
        const { subscriptionId, planVersionId } = target;
        const owner = yield* customerMapping(tx, tables, customer.id);
        if (!owner.mappingId || owner.stripeCustomerId !== stripeCustomerId)
          return yield* new StartBindingConflict({ subscriptionId });
        const stripeCustomerMappingId = owner.mappingId;
        // @lat: [[subscription#Change currency]]
        // Unprepared selections cannot reserve a currency against each other.
        const bindings = yield* tx.all(
          tables.synza_stripe_subscription
            .where({ stripeCustomerMappingId })
            .include({ pendingSubscription: { planVersion: true } }),
        );
        for (const row of bindings) {
          if (
            row.pendingSubscriptionId &&
            row.pendingSubscription?.planVersion?.priceCurrency !== currency
          )
            return yield* new CurrencyConflict({ stripeCustomerId, currency });
        }
        const { rows } = yield* validatedMappings(tx, tables, planVersionId);
        const price = Arr.findFirst(
          rows,
          (row) =>
            row.billingInterval === target.interval &&
            row.billingIntervalCount === target.intervalCount,
        );
        if (Option.isNone(price))
          return yield* new MappingConflict({ planVersionId, field: "selected cycle" });
        yield* tx.insert(tables.synza_stripe_subscription, {
          stripeCustomerMappingId,
          pendingSubscriptionId: subscriptionId,
          paymentRoute: route.route,
        });
        return {
          _tag: "Dispatch",
          subscriptionId,
          stripePriceId: price.value.stripePriceId,
          ...route,
        } as const;
      }),
    );
  });
  return { mappings, binding, prepare };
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
    if (page?.object !== "list" || !Array.isArray(page.data) || typeof page.has_more !== "boolean")
      return yield* invalidResponse(stripeCustomerId, "subscriptions");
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
    status: Schema.Literals([
      "incomplete",
      "incomplete_expired",
      "trialing",
      "active",
      "past_due",
      "canceled",
      "unpaid",
      "paused",
    ]),
    currency: Schema.String.check(Schema.isPattern(/^[a-z]{3}$/u)),
  }),
);

type Tables = SyncTables & Pick<typeof app, "synza_stripe_subscription" | "synza_stripe_plan">;
interface Target {
  readonly subscriptionId: string;
  readonly planVersionId: string;
  readonly interval: "month" | "year";
  readonly intervalCount: number;
}
class StartBindingConflict extends Data.TaggedError("StartBindingConflict")<{
  subscriptionId: string;
}> {}
class CurrencyConflict extends Data.TaggedError("CurrencyConflict")<{
  stripeCustomerId: string;
  currency: Currency;
}> {}
