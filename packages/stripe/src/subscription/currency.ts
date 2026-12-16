/* Reject a currency that conflicts with Stripe subscriptions for the same Customer. */
import { Data, Effect, Schema } from "effect";
import type Stripe from "stripe";

import { options } from "#setup/protocol.ts";
import { id, invalidResponse, read, validPage } from "#setup/read.ts";

import { SubscriptionStatus } from "./verification.ts";
// @lat: [[stripe#Currency changes]]
export const checkCurrency = Effect.fnUntraced(function* (
  client: Stripe,
  stripeCustomerId: string,
  currency: string,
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

export class CurrencyConflict extends Data.TaggedError("CurrencyConflict")<{
  stripeCustomerId: string;
  currency: string;
}> {}
