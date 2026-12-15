/* Publish Stripe Products and Prices for declared Plans. */
import { Data, Effect } from "effect";
import Stripe from "stripe";

import type { Price } from "synza/plugin";

import { apiVersion } from "#setup/protocol.ts";

class ResourceInvalid extends Data.TaggedError("ResourceInvalid")<{ readonly reason: string }> {}
class PublicationUnknown extends Data.TaggedError("PublicationUnknown")<{
  readonly reason: string;
}> {}

// @lat: [[stripe#Integration scope and API version]]
const options = { apiVersion } satisfies Stripe.RequestOptions;

// @lat: [[stripe#Display metadata]]
export function syncProductName(client: Stripe, id: string, name: string) {
  return Effect.match(
    Effect.tryPromise(() => client.products.update(id, { name }, options)),
    {
      onSuccess: () => "synced" as const,
      onFailure: ({ cause }): "failed" | "uncertain" => {
        const status = cause instanceof Stripe.errors.StripeError ? cause.statusCode : undefined;
        return status === 400 || status === 404 ? "failed" : "uncertain";
      },
    },
  );
}

// @lat: [[stripe#Catalog publication#Interrupted push]]
const createResource = Effect.fnUntraced(function* (
  create: () => PromiseLike<{ readonly id: string }>,
  resource: string,
  fallback: string,
) {
  const unknown = () =>
    new PublicationUnknown({ reason: `Cannot confirm ${resource}. Retry publication.` });
  const { id } = yield* Effect.tryPromise({
    try: create,
    catch: (cause) => {
      if (!(cause instanceof Stripe.errors.StripeError) || cause.statusCode !== 400)
        return unknown();
      const { param } = cause;
      const fields = [
        "name",
        "product",
        "currency",
        "unit_amount",
        "recurring[interval]",
        "recurring[interval_count]",
      ];
      const field = param && fields.includes(param) ? param : fallback;
      return new ResourceInvalid({ reason: `Stripe refused ${resource}. Check ${field}.` });
    },
  });
  if (typeof id !== "string" || !id.trim()) return yield* unknown();
  return id;
});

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
