/* Publish Stripe Products and Prices for declared Plans. */
import { Data, Effect, Redacted } from "effect";
import type Stripe from "stripe";

import { apiVersion, stripeError } from "#setup/protocol.ts";

type Price = { readonly amountCents: string } & (
  | { readonly interval: "once" }
  | { readonly interval: "month" | "year"; readonly intervalCount: number }
);

export function createProduct(client: Stripe, name: string) {
  return createResource(
    () => client.products.create({ name }, options),
    "Product creation",
    "the Product name",
  );
}

// @lat: [[stripe#Catalog publication]]
export function createPrice(client: Stripe, productId: string, currency: string, price: Price) {
  const params: Stripe.PriceCreateParams = {
    product: productId,
    unit_amount: Number(price.amountCents),
    currency,
  };
  if (price.interval !== "once")
    params.recurring = { interval: price.interval, interval_count: price.intervalCount };
  const cycle = price.interval === "once" ? "once" : `${price.interval}/${price.intervalCount}`;
  return createResource(
    () => client.prices.create(params, options),
    `Price creation for ${productId} (${cycle})`,
    "the declared terms",
  );
}

// @lat: [[stripe#Display metadata]]
export function syncProductName(client: Stripe, id: string, name: string) {
  return Effect.match(
    Effect.tryPromise({
      try: () => client.products.update(id, { name }, options),
      catch: stripeError,
    }),
    {
      onSuccess: () => ({ display: "synced" }) as const,
      onFailure: (error) =>
        ({
          display: error.statusCode === 400 || error.statusCode === 404 ? "failed" : "uncertain",
          displayCause: Redacted.make(error),
        }) as const,
    },
  );
}

// @lat: [[stripe#Catalog publication#Interrupted push]]
const createResource = Effect.fnUntraced(function* (
  create: () => PromiseLike<{ readonly id: string }>,
  resource: string,
  fallback: string,
) {
  const unknown = (cause?: Redacted.Redacted<Stripe.errors.StripeError>) =>
    new PublicationUnknown({ reason: `Cannot confirm ${resource}. Retry publication.`, cause });
  const { id } = yield* Effect.tryPromise({
    try: create,
    catch: (failure) => {
      const error = stripeError(failure);
      const cause = Redacted.make(error);
      if (error.statusCode !== 400) return unknown(cause);
      const { param } = error;
      const fields = [
        "name",
        "product",
        "currency",
        "unit_amount",
        "recurring[interval]",
        "recurring[interval_count]",
      ];
      const field = param && fields.includes(param) ? param : fallback;
      return new ResourceInvalid({ reason: `Stripe refused ${resource}. Check ${field}.`, cause });
    },
  });
  if (typeof id !== "string" || !id.trim()) return yield* unknown();
  return id;
});

// @lat: [[stripe#Integration scope and API version]]
const options = { apiVersion } satisfies Stripe.RequestOptions;

class ResourceInvalid extends Data.TaggedError("ResourceInvalid")<{
  readonly reason: string;
  readonly cause: Redacted.Redacted<Stripe.errors.StripeError>;
}> {}
class PublicationUnknown extends Data.TaggedError("PublicationUnknown")<{
  readonly reason: string;
  readonly cause?: Redacted.Redacted<Stripe.errors.StripeError>;
}> {}
