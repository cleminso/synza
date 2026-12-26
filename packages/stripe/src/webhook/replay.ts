/* Retrieve and sign one authenticated Stripe test snapshot for local replay. */
import { Data, Effect, Redacted } from "effect";
import type Stripe from "stripe";

import { options } from "#setup/protocol.ts";
import { read, validId } from "#setup/read.ts";

import { validateSnapshot } from "./verification.ts";
import type { WebhookConfig } from "./verification.ts";

// @lat: [[webhookDelivery#Local test replay]]
export const prepareTestEvent = Effect.fnUntraced(function* (
  client: Stripe,
  webhook: WebhookConfig,
  eventId: string,
) {
  const { STRIPE_SECRET_KEY: apiKey, STRIPE_WEBHOOK_SECRET } = process.env;
  if (webhook.livemode || !apiKey || !/^[sr]k_test_\w+$/.test(apiKey))
    return yield* new ReplayFailed("Replay requires a test provider and a test STRIPE_SECRET_KEY.");
  if (webhook.secret !== STRIPE_WEBHOOK_SECRET)
    return yield* new ReplayFailed(
      "Set STRIPE_WEBHOOK_SECRET to the local webhook signing secret.",
    );
  if (!validId(eventId) || !eventId.startsWith("evt_") || eventId.length === 4)
    return yield* new ReplayFailed("Specify a Stripe event ID starting with evt_.");

  // Override the client's default credential on both reads with the checked test key.
  const request = { ...options, apiKey };
  const account = yield* read(webhook.account, "account", () =>
    client.accounts.retrieve(null, {}, request),
  ).pipe(
    Effect.mapError((cause) => new ReplayFailed("Could not retrieve the Stripe account.", cause)),
  );
  if (account?.lastResponse?.statusCode !== 200 || account.id !== webhook.account)
    return yield* new ReplayFailed(
      "Cannot verify the configured Stripe account with this test key.",
    );
  const event = yield* read(eventId, "event", () =>
    client.events.retrieve(eventId, {}, request),
  ).pipe(
    Effect.mapError(
      (cause) => new ReplayFailed("Could not retrieve the Stripe test event.", cause),
    ),
  );
  if (event?.lastResponse?.statusCode !== 200 || event.id !== eventId)
    return yield* new ReplayFailed("Stripe did not return the requested event.");

  // Keep fields outside the ingress decoder, including the original request identity.
  const body = JSON.stringify({ ...event, account: event.account ?? account.id });
  yield* validateSnapshot(webhook, body).pipe(
    Effect.mapError(
      (cause) =>
        new ReplayFailed(
          "Invalid event snapshot. Check account, test mode and API version.",
          cause,
        ),
    ),
  );
  const signature = yield* Effect.tryPromise({
    try: () =>
      client.webhooks.generateTestHeaderStringAsync({ payload: body, secret: webhook.secret }),
    catch: (cause) => new ReplayFailed("Could not sign the test event.", cause),
  });
  return Redacted.make({ body, headers: { "Stripe-Signature": signature } });
});

class ReplayFailed extends Data.TaggedError("ReplayFailed")<{
  userMessage: string;
  cause: Redacted.Redacted<unknown>;
}> {
  constructor(userMessage: string, cause?: unknown) {
    super({ userMessage, cause: Redacted.make(cause) });
  }
}
