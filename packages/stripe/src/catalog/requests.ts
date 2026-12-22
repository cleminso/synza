/* Create fixed Stripe billing resources and classify ambiguous responses. */
import { Data, Effect, Redacted } from "effect";
import type Stripe from "stripe";

import type { Price } from "synza/provider";

import { apiVersion, stripeError } from "#setup/protocol.ts";

const options = { apiVersion } satisfies Stripe.RequestOptions;

export function createProduct(client: Stripe, name: string) {
  return create("Product", () => client.products.create({ name }, options));
}

// @lat: [[stripe#Catalog publication]]
export function createPrice(client: Stripe, product: string, currency: string, price: Price) {
  return create("Price", () =>
    client.prices.create(
      {
        product,
        currency,
        unit_amount: Number(price.amountCents),
        ...(price.interval !== "once" && {
          recurring: { interval: price.interval, interval_count: price.intervalCount },
        }),
      },
      options,
    ),
  );
}

// @lat: [[stripe#Display metadata]]
export function updateProductName(client: Stripe, id: string, name: string) {
  return Effect.match(
    Effect.tryPromise({
      try: () => client.products.update(id, { name }, options),
      catch: stripeError,
    }),
    {
      onFailure: (error): "failed" | "uncertain" => (refused(error) ? "failed" : "uncertain"),
      onSuccess: () => undefined,
    },
  );
}

function refused(error: Stripe.errors.StripeError) {
  return [400, 401, 403, 404].some((status) => status === error.statusCode);
}

// @lat: [[stripe#Catalog publication#Interrupted push]]
const create = Effect.fnUntraced(function* (
  resource: string,
  request: () => PromiseLike<{ id: string }>,
) {
  const reason = `Cannot confirm Stripe ${resource} creation`;

  const { id } = yield* Effect.tryPromise({
    try: request,
    catch: (cause) => {
      const error = stripeError(cause);
      if (!refused(error)) return new PublicationUnknown({ reason, cause: Redacted.make(error) });

      const field =
        error.param &&
        [
          "name",
          "currency",
          "product",
          "unit_amount",
          "recurring[interval]",
          "recurring[interval_count]",
        ].includes(error.param)
          ? `: ${error.param}`
          : "";
      return new ResourceInvalid({
        reason: `Stripe rejected ${resource}${field}`,
        cause: Redacted.make(error),
      });
    },
  });

  if (typeof id !== "string" || !id.trim()) return yield* new PublicationUnknown({ reason });
  return id;
});

class ResourceInvalid extends Data.TaggedError("ResourceInvalid")<{
  reason: string;
  cause: Redacted.Redacted<unknown>;
}> {}

class PublicationUnknown extends Data.TaggedError("PublicationUnknown")<{
  reason: string;
  cause?: Redacted.Redacted<unknown>;
}> {}
