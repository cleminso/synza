/* Dispatch paid Starts once and locate original Stripe resources after lost responses. */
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
      if (rejected(error)) return new DirectDispatchRejected({ subscriptionId, cause });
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
export const createCheckout = Effect.fnUntraced(function* (
  client: Stripe,
  permission: CheckoutPermission,
) {
  const { subscriptionId, stripeCustomerId, stripePriceId, successUrl, cancelUrl } = permission;
  const created = yield* Effect.tryPromise({
    try: () =>
      client.checkout.sessions.create(
        {
          mode: "subscription",
          customer: stripeCustomerId,
          allowed_payment_method_types: ["card"],
          line_items: [{ price: stripePriceId, quantity: 1 }],
          client_reference_id: subscriptionId,
          subscription_data: { metadata: { synza_subscription_id: subscriptionId } },
          success_url: successUrl,
          cancel_url: cancelUrl,
        },
        { ...options, idempotencyKey: `subscription:checkout:${subscriptionId}` },
      ),
    catch: (failure) => {
      const error = stripeError(failure);
      const cause = Redacted.make(error);
      return rejected(error)
        ? new CheckoutDispatchRejected({ subscriptionId, cause })
        : new CheckoutDispatchUnknown({ subscriptionId, cause });
    },
  });
  if (
    created?.object !== "checkout.session" ||
    !validId(created.id) ||
    created.mode !== "subscription" ||
    created.client_reference_id !== subscriptionId ||
    id(created.customer) !== stripeCustomerId
  )
    return yield* new CheckoutDispatchUnknown({ subscriptionId });
  return created.id;
});
export interface CheckoutPermission {
  readonly subscriptionId: string;
  readonly stripeCustomerId: string;
  readonly stripePriceId: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
}
function rejected(error: Stripe.errors.StripeError) {
  return (
    error instanceof Stripe.errors.StripeAuthenticationError ||
    error instanceof Stripe.errors.StripePermissionError ||
    (error instanceof Stripe.errors.StripeInvalidRequestError &&
      error.rawType === "invalid_request_error")
  );
}

// @lat: [[stripe#Operation identity and correlation]]
export function findCheckout(client: Stripe, customer: string, subscriptionId: string) {
  return unique(
    subscriptionId,
    "Checkout Session",
    (cursor) => client.checkout.sessions.list({ customer, limit: 100, ...cursor }, options),
    (row) =>
      row.object === "checkout.session" &&
      row.mode === "subscription" &&
      id(row.customer) === customer &&
      row.client_reference_id === subscriptionId,
  );
}
export const readCheckout = Effect.fnUntraced(function* (client: Stripe, sessionId: string) {
  const session = yield* read(sessionId, "read subscription Checkout", () =>
    client.checkout.sessions.retrieve(sessionId, { expand: ["line_items"] }, options),
  );
  if (session?.object !== "checkout.session" || session.id !== sessionId)
    return yield* invalidResponse(sessionId, "Checkout identity");
  return session;
});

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
  const unresolved = (reason: "missing" | "ambiguous") =>
    resource === "Checkout Session"
      ? new UnresolvedCheckout({ subscriptionId: reference, reason })
      : new UnresolvedDirectStart({ reference, resource, reason });
  while (true) {
    const page = yield* read(reference, resource, () =>
      list(cursor ? { starting_after: cursor } : {}),
    );
    if (!validPage(page)) return yield* invalidResponse(reference, resource);
    for (const row of page.data) {
      if (!validId(row?.id) || seen.has(row.id)) return yield* invalidResponse(reference, resource);
      seen.add(row.id);
      if (!matches(row)) continue;
      if (Option.isSome(result)) return yield* unresolved("ambiguous");
      result = Option.some(row.id);
    }
    if (!page.has_more) return yield* Effect.fromOption(result, () => unresolved("missing"));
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
class UnresolvedCheckout extends Data.TaggedError("UnresolvedCheckout")<{
  subscriptionId: string;
  reason: "missing" | "ambiguous";
}> {}
class CheckoutDispatchRejected extends Data.TaggedError("CheckoutDispatchRejected")<{
  subscriptionId: string;
  cause: Redacted.Redacted<Stripe.errors.StripeError>;
}> {}
class CheckoutDispatchUnknown extends Data.TaggedError("CheckoutDispatchUnknown")<{
  subscriptionId: string;
  cause?: Redacted.Redacted<Stripe.errors.StripeError>;
}> {}
