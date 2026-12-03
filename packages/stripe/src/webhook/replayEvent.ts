import { Effect } from "effect";
import Stripe from "stripe";

import { SynzaError } from "synza/error";

import { stripeDestination } from "#internal/stripeDestination.ts";
import { stripeApiVersion, stripeRequestOptions } from "#internal/stripeRequest.ts";

// @lat: [[stripeNotifications#Development delivery retry]]
// Replay is a signed HTTP delivery, not a receipt reset or a billing recovery path.
export const replayStripeEventEffect = Effect.fnUntraced(function* (options: {
  readonly apiKey: string;
  readonly signingSecret: string;
  readonly eventId: string;
  readonly url: string;
}) {
  if (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test") {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message: "Stripe replay requires NODE_ENV=development or test.",
      }),
    );
  }
  if (
    !/^[sr]k_test_.+$/u.test(options.apiKey) ||
    !options.signingSecret.startsWith("whsec_") ||
    !/^evt_[A-Za-z0-9_]+$/u.test(options.eventId)
  ) {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message:
          "Replay requires a test API key, a webhook signing secret, and one original event ID.",
      }),
    );
  }
  const url = yield* Effect.try({
    try: () => {
      const url = new URL(options.url);
      // Literal loopback addresses avoid DNS resolution and rebinding.
      if (
        url.protocol !== "http:" ||
        (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]") ||
        url.username ||
        url.password ||
        options.url.includes("?") ||
        options.url.includes("#")
      ) {
        throw new Error();
      }
      return url;
    },
    catch: () =>
      new SynzaError({
        code: "INVALID_INPUT",
        message: "Replay requires an HTTP loopback URL without credentials, query, or fragment.",
      }),
  });
  const stripe = new Stripe(options.apiKey, { timeout: 10_000 });
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(
      () =>
        new SynzaError({
          code: "STRIPE_READ",
          message: "Could not verify the Stripe replay destination.",
        }),
    ),
  );
  if (destination.livemode) {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message: "Replay requires a test Stripe destination.",
      }),
    );
  }
  const event = yield* Effect.tryPromise({
    try: () => stripe.events.retrieve(options.eventId, {}, stripeRequestOptions),
    catch: () =>
      new SynzaError({
        code: "STRIPE_READ",
        message: "Could not retrieve the original Stripe event.",
      }),
  });
  if (
    event.object !== "event" ||
    event.id !== options.eventId ||
    event.livemode !== false ||
    event.api_version !== stripeApiVersion ||
    (event.account !== undefined && event.account !== destination.accountId) ||
    (event.context !== undefined && event.context !== destination.accountId)
  ) {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message:
          "The original Stripe event does not match the test destination and pinned API version.",
      }),
    );
  }
  const delivery = yield* Effect.tryPromise({
    try: async () => {
      // Bind account-less snapshots to the authenticated account. A different
      // local signing secret must not redirect the original event to another account.
      const envelope =
        event.account === undefined ? { ...event, account: destination.accountId } : event;
      const payload = JSON.stringify(envelope);
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({
        payload,
        secret: options.signingSecret,
      });
      return fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": signature },
        body: payload,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    },
    catch: () =>
      new SynzaError({ code: "WEBHOOK_DELIVERY", message: "Local webhook delivery failed." }),
  });
  // Never print the response body: ingress diagnostics can contain secrets.
  yield* Effect.tryPromise({
    try: async () => {
      await delivery.body?.cancel();
    },
    catch: () =>
      new SynzaError({ code: "WEBHOOK_DELIVERY", message: "Local webhook delivery failed." }),
  });
  if (!delivery.ok) {
    return yield* Effect.fail(
      new SynzaError({
        code: "WEBHOOK_DELIVERY",
        message: `Local webhook rejected the event (HTTP ${delivery.status}).`,
      }),
    );
  }
  return { eventId: event.id, status: delivery.status };
});
