import { Data, Effect } from "effect";
import type Stripe from "stripe";

export type StripeDestination = { accountId: string; livemode: boolean; scope: string };

export class StripeDestinationError extends Data.TaggedError("StripeDestinationError")<{
  readonly code: "STRIPE_READ" | "INVALID_EVIDENCE";
  readonly message: string;
  readonly cause?: unknown;
}> {}

export const stripeDestination = Effect.fnUntraced(function* (
  stripe: Stripe,
  requestOptions: Stripe.RequestOptions,
): Effect.fn.Return<StripeDestination, StripeDestinationError> {
  const account = yield* Effect.tryPromise({
    try: () => stripe.accounts.retrieve(null, {}, requestOptions),
    catch: (cause) =>
      new StripeDestinationError({
        code: "STRIPE_READ",
        message: "Could not establish the Stripe account.",
        cause,
      }),
  });
  const balance = yield* Effect.tryPromise({
    try: () => stripe.balance.retrieve({}, requestOptions),
    catch: (cause) =>
      new StripeDestinationError({
        code: "STRIPE_READ",
        message: "Could not establish the Stripe mode.",
        cause,
      }),
  });
  if (!account.id || typeof balance.livemode !== "boolean") {
    return yield* new StripeDestinationError({
      code: "INVALID_EVIDENCE",
      message: "Stripe destination is unknown.",
    });
  }
  return {
    accountId: account.id,
    livemode: balance.livemode,
    scope: `${account.id}:${balance.livemode}`,
  };
});
