/* Inspect the Stripe destination without opening storage or changing registrations. */
import { Data, Effect, Redacted } from "effect";
import type Stripe from "stripe";

import type { Diagnostic } from "synza/provider";

import { supportedEvents } from "#webhook/events.ts";

import { apiVersion, options } from "./protocol.ts";
import { read, validId, validPage } from "./read.ts";

const invalid: Diagnostic = { status: "unavailable", detail: "invalid response" };

// @lat: [[cli#Commands]]
export const diagnostics = Effect.fnUntraced(function* (
  client: Stripe,
  account: string,
  livemode: boolean,
) {
  const [identity, balance] = yield* destination(client, account, livemode, options);
  return {
    "Stripe account": identity,
    "Stripe mode": balance,
    "Stripe webhooks":
      identity.status === "ok" && balance.status === "ok"
        ? yield* registration(client, account, livemode).pipe(recover)
        : ({ status: "unavailable", detail: "destination unverified" } as const),
  } as const;
});

class ListenerFailed extends Data.TaggedError("ListenerFailed")<{ userMessage: string }> {}

// @lat: [[webhookDelivery#Local listening]]
export const prepareTestListener = Effect.fnUntraced(function* (
  client: Stripe,
  account: string,
  livemode: boolean,
  key: Redacted.Redacted<string>,
) {
  const apiKey = Redacted.value(key);
  if (livemode || !/^[sr]k_test_\w+$/.test(apiKey))
    return yield* new ListenerFailed({
      userMessage: "Listen requires a test provider and a test STRIPE_SECRET_KEY.",
    });
  // Stripe CLI listens to @self, not the SDK client's account or context override.
  if (client.getApiField("stripeAccount") || client.getApiField("stripeContext"))
    return yield* new ListenerFailed({
      userMessage: "Listen requires the test key's own Stripe account without a context override.",
    });
  const [identity, balance] = yield* destination(client, account, false, { ...options, apiKey });
  if (identity.status !== "ok")
    return yield* new ListenerFailed({
      userMessage: "Cannot verify the configured Stripe account.",
    });
  if (balance.status !== "ok")
    return yield* new ListenerFailed({ userMessage: "Cannot verify Stripe test mode." });
  return { events: supportedEvents, apiVersion };
});

function destination(
  client: Stripe,
  account: string,
  livemode: boolean,
  request: Stripe.RequestOptions,
) {
  return Effect.all(
    [
      read(account, "account", () => client.accounts.retrieve(null, {}, request)).pipe(
        Effect.map((response): Diagnostic =>
          response?.lastResponse?.statusCode !== 200 || !validId(response.id)
            ? invalid
            : response.id === account
              ? { status: "ok" }
              : { status: "failed", detail: "account mismatch" },
        ),
        recover,
      ),
      read(account, "balance", () => client.balance.retrieve({}, request)).pipe(
        Effect.map((response): Diagnostic =>
          response?.lastResponse?.statusCode !== 200 || typeof response.livemode !== "boolean"
            ? invalid
            : response.livemode === livemode
              ? { status: "ok", detail: livemode ? "live" : "test" }
              : { status: "failed", detail: "mode mismatch" },
        ),
        recover,
      ),
    ],
    { concurrency: 2 },
  );
}

const recover = Effect.catch((error: Effect.Error<ReturnType<typeof read>>) =>
  Effect.succeed<Diagnostic>(
    error._tag === "InvalidStripeResponse"
      ? invalid
      : { status: "unavailable", detail: "request failed" },
  ),
);

// @lat: [[stripe#Integration scope and API version]]
const registration = Effect.fnUntraced(function* (
  client: Stripe,
  account: string,
  livemode: boolean,
) {
  let cursor: string | undefined;
  do {
    const page = yield* read(account, "webhook endpoints", () =>
      client.webhookEndpoints.list({ limit: 100, starting_after: cursor }, options),
    );
    if (page?.lastResponse?.statusCode !== 200 || !validPage(page)) return invalid;
    for (const endpoint of page.data) {
      if (
        !validId(endpoint?.id) ||
        (endpoint.status !== "enabled" && endpoint.status !== "disabled") ||
        typeof endpoint.livemode !== "boolean" ||
        (endpoint.api_version !== null &&
          (typeof endpoint.api_version !== "string" || !endpoint.api_version.trim()))
      )
        return invalid;
      if (
        endpoint.status === "enabled" &&
        endpoint.livemode === livemode &&
        endpoint.api_version === apiVersion
      )
        return {
          status: "unavailable",
          detail: "enabled endpoint with pinned version; destination unverified",
        } as const;
    }
    if (!page.has_more)
      return { status: "failed", detail: "no enabled endpoint with pinned version" } as const;
    const next = page.data.at(-1)?.id;
    if (!next || next === cursor) return invalid;
    cursor = next;
  } while (true);
});
