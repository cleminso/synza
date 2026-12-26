/* Inspect the Stripe destination without opening storage or changing registrations. */
import { Effect } from "effect";
import type Stripe from "stripe";

import type { Diagnostic } from "synza/provider";

import { apiVersion, options } from "./protocol.ts";
import { read, validId, validPage } from "./read.ts";

const invalid: Diagnostic = { status: "unavailable", detail: "invalid response" };

// @lat: [[cli#Commands]]
export const diagnostics = Effect.fnUntraced(function* (
  client: Stripe,
  account: string,
  livemode: boolean,
) {
  const [identity, balance] = yield* Effect.all(
    [
      read(account, "account", () => client.accounts.retrieve(null, {}, options)).pipe(
        Effect.map((response): Diagnostic =>
          response?.lastResponse?.statusCode !== 200 || !validId(response.id)
            ? invalid
            : response.id === account
              ? { status: "ok" }
              : { status: "failed", detail: "account mismatch" },
        ),
        recover,
      ),
      read(account, "balance", () => client.balance.retrieve({}, options)).pipe(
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
  return {
    "Stripe account": identity,
    "Stripe mode": balance,
    "Stripe webhooks":
      identity.status === "ok" && balance.status === "ok"
        ? yield* registration(client, account, livemode).pipe(recover)
        : ({ status: "unavailable", detail: "destination unverified" } as const),
  } as const;
});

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
