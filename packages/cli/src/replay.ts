/* Confirm one local test delivery without opening billing storage. */
import { NodeHttpClient } from "@effect/platform-node";
import { Console, Effect, Redacted } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { HttpBody, HttpClient } from "effect/http";

import { loadConfiguration, projectFlags } from "./configuration.ts";
import { confirm, problem } from "./interaction.ts";

// @lat: [[webhookDelivery#Local test replay]]
export const replay = Command.make(
  "replay",
  {
    ...projectFlags,
    eventId: Argument.String("eventId"),
    forwardTo: Flag.String("forward-to").pipe(
      Flag.withDescription("Local webhook URL, e.g. http://127.0.0.1:3000/api/synza/webhook"),
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Approve retrieval and local delivery."),
    ),
  },
  Effect.fnUntraced(function* (flags) {
    const { options } = yield* loadConfiguration(flags);
    const { prepareTestEvent } = options.provider;
    if (!prepareTestEvent) return yield* problem("This provider does not support test replay.");
    if (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test")
      return yield* problem("Replay requires NODE_ENV=development or NODE_ENV=test.");
    const url = localWebhook(flags.forwardTo);
    if (!url)
      return yield* problem("Use an HTTP loopback IP without credentials, query or fragment.");
    if (
      !flags.yes &&
      !(yield* confirm("Retrieve one test event and send it to the local webhook?"))
    )
      return yield* Console.log("Replay cancelled.");
    const signed = yield* prepareTestEvent(flags.eventId).pipe(
      Effect.mapError((error) => problem(error.userMessage, error)),
    );
    const { body, headers } = Redacted.value(signed);
    const response = yield* HttpClient.post(url, {
      headers,
      body: HttpBody.text(body, "application/json"),
    }).pipe(
      // A global fetch dispatcher can proxy even literal loopback addresses.
      Effect.provide(NodeHttpClient.layerNodeHttp),
      Effect.mapError((cause) =>
        problem("No webhook acknowledgment. Check local processing before retrying.", cause),
      ),
    );
    if (response.status < 200 || response.status >= 300)
      return yield* problem(
        `Local webhook returned HTTP ${response.status}. Check local processing before retrying.`,
      );
    yield* Console.log("Local webhook acknowledged the test event.");
  }),
).pipe(Command.withDescription("Replay one original test event through a local HTTP webhook."));

export function localWebhook(input: string) {
  // URL parsing alone accepts shortened, octal and hexadecimal IPv4 addresses.
  const url = URL.parse(input);
  const literal = /^http:\/\/(127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:\/[^\\?#\s]*)?$/.exec(input);
  return url && literal?.[1] === url.hostname ? url : undefined;
}
