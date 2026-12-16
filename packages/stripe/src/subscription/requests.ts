/* Create a Direct Subscription once and locate its original payment after lost responses. */
import { Data, Effect, Option, Redacted } from "effect";
import Stripe from "stripe";

import { options, stripeError } from "#setup/protocol.ts";
import { id, invalidResponse, read, validId, validPage } from "#setup/read.ts";

// @lat: [[stripe#Remote execution and local acceptance]]
export const createDirect = Effect.fnUntraced(function* (
  client: Stripe,
  permission: DirectPermission,
) {
  const { subscriptionId, stripeCustomerId, cardId, stripePriceId } = permission;
  const created = yield* Effect.tryPromise({
    try: () =>
      client.subscriptions.create(
        {
          customer: stripeCustomerId,
          collection_method: "charge_automatically",
          payment_behavior: "allow_incomplete",
          default_payment_method: cardId,
          payment_settings: { payment_method_types: ["card"] },
          items: [{ price: stripePriceId, quantity: 1 }],
          metadata: { synza_subscription_id: subscriptionId },
        },
        { ...options, idempotencyKey: `subscription:start:${subscriptionId}` },
      ),
    catch: (failure) => {
      const error = stripeError(failure);
      const cause = Redacted.make(error);
      // A generic 400 can also wrap an API failure. Require a specific rejection.
      if (
        error instanceof Stripe.errors.StripeAuthenticationError ||
        error instanceof Stripe.errors.StripePermissionError ||
        (error instanceof Stripe.errors.StripeInvalidRequestError &&
          error.rawType === "invalid_request_error")
      )
        return new DirectDispatchRejected({ subscriptionId, cause });
      return new DirectDispatchUnknown({ subscriptionId, cause });
    },
  });
  if (
    created?.object !== "subscription" ||
    !validId(created.id) ||
    id(created.customer) !== stripeCustomerId ||
    created.metadata?.synza_subscription_id !== subscriptionId
  )
    return yield* new DirectDispatchUnknown({ subscriptionId });
  const invoiceId = id(created.latest_invoice);
  const invalidInvoice = created.latest_invoice != null && !validId(invoiceId);
  return {
    links: { stripeSubscriptionId: created.id, stripeInvoiceId: invalidInvoice ? null : invoiceId },
    invalidInvoice,
  };
});

export type DirectLinks = Effect.Success<ReturnType<typeof createDirect>>["links"];

export interface DirectPermission {
  readonly subscriptionId: string;
  readonly stripeCustomerId: string;
  readonly stripePriceId: string;
  readonly cardId: string;
}

// @lat: [[stripe#Operation identity and correlation]]
export function findSubscription(client: Stripe, customer: string, subscriptionId: string) {
  return unique(
    subscriptionId,
    "Subscription",
    (cursor) =>
      client.subscriptions.list({ customer, status: "all", limit: 100, ...cursor }, options),
    (row) =>
      row.object === "subscription" &&
      id(row.customer) === customer &&
      row.metadata?.synza_subscription_id === subscriptionId,
  );
}

// @lat: [[stripe#Verification by operation]]
export function findInitialInvoice(client: Stripe, customer: string, subscription: string) {
  return unique(
    subscription,
    "initial invoice",
    (cursor) => client.invoices.list({ customer, subscription, limit: 100, ...cursor }, options),
    (row) =>
      row.object === "invoice" &&
      row.billing_reason === "subscription_create" &&
      id(row.customer) === customer &&
      id(row.parent?.subscription_details?.subscription ?? null) === subscription,
  );
}

const unique = Effect.fnUntraced(function* <T extends { id: string }>(
  reference: string,
  resource: string,
  list: (cursor: { starting_after?: string }) => PromiseLike<Stripe.ApiList<T>>,
  matches: (row: T) => boolean,
) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  let result = Option.none<string>();
  while (true) {
    const page = yield* read(reference, resource, () =>
      list(cursor ? { starting_after: cursor } : {}),
    );
    if (!validPage(page)) return yield* invalidResponse(reference, resource);
    for (const row of page.data) {
      if (!validId(row?.id) || seen.has(row.id)) return yield* invalidResponse(reference, resource);
      seen.add(row.id);
      if (!matches(row)) continue;
      if (Option.isSome(result))
        return yield* new UnresolvedDirectStart({ reference, resource, reason: "ambiguous" });
      result = Option.some(row.id);
    }
    if (!page.has_more)
      return yield* Effect.fromOption(
        result,
        () => new UnresolvedDirectStart({ reference, resource, reason: "missing" }),
      );
    cursor = page.data.at(-1)?.id;
    if (!cursor) return yield* invalidResponse(reference, resource);
  }
});

export const readSubscription = Effect.fnUntraced(function* (
  client: Stripe,
  resourceId: string,
  params: Stripe.SubscriptionRetrieveParams = {},
) {
  const subscription = yield* read(resourceId, "read Subscription", () =>
    client.subscriptions.retrieve(resourceId, params, options),
  );
  if (subscription?.object !== "subscription" || subscription.id !== resourceId)
    return yield* invalidResponse(resourceId, "Subscription identity");
  return subscription;
});

export const readInvoice = Effect.fnUntraced(function* (client: Stripe, resourceId: string) {
  const invoice = yield* read(resourceId, "read invoice", () =>
    client.invoices.retrieve(resourceId, {}, options),
  );
  if (invoice?.object !== "invoice" || invoice.id !== resourceId)
    return yield* invalidResponse(resourceId, "invoice identity");
  return invoice;
});

class DirectDispatchRejected extends Data.TaggedError("DirectDispatchRejected")<{
  subscriptionId: string;
  cause: Redacted.Redacted<Stripe.errors.StripeError>;
}> {}
class DirectDispatchUnknown extends Data.TaggedError("DirectDispatchUnknown")<{
  subscriptionId: string;
  cause?: Redacted.Redacted<Stripe.errors.StripeError>;
}> {}
class UnresolvedDirectStart extends Data.TaggedError("UnresolvedDirectStart")<{
  reference: string;
  resource: string;
  reason: "missing" | "ambiguous";
}> {}
