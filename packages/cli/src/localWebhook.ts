/* Validate local webhook destinations before importing host code. */
import { Effect } from "effect";
import { Flag } from "effect/cli";

import { problem } from "./interaction.ts";

// @lat: [[cli#Listener configuration]]
export const forwardTo = Flag.String("forward-to").pipe(
  Flag.withDescription("Local webhook URL, e.g. http://127.0.0.1:3000/api/synza/webhook"),
  Flag.mapEffect((input) => {
    const url = localWebhook(input);
    return url
      ? Effect.succeed(url)
      : Effect.fail(problem("Use an HTTP loopback IP without credentials, query or fragment."));
  }),
);

export function localWebhook(input: string) {
  // URL parsing alone accepts shortened, octal and hexadecimal IPv4 addresses.
  const url = URL.parse(input);
  const literal = /^http:\/\/(127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:\/[^\\?#\s]*)?$/.exec(input);
  return url && literal?.[1] === url.hostname ? url : undefined;
}
