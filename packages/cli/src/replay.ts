import { resolve } from "node:path";

import { Console, Effect } from "effect";
import { createJiti } from "jiti";

import { SynzaError } from "synza/effect";

// @lat: [[stripeNotifications#Development delivery retry]]
export const replay = Effect.fn("synza.replay")(function* (options: {
  readonly event: string;
  readonly url: string;
  readonly yes: boolean;
}) {
  if (!options.yes) {
    return yield* Effect.fail(
      new SynzaError({ code: "INVALID_INPUT", message: "Stripe replay requires explicit --yes." }),
    );
  }
  if (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test") {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message: "Stripe replay requires NODE_ENV=development or test.",
      }),
    );
  }
  const apiKey = process.env.STRIPE_API_KEY;
  const signingSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!apiKey || !signingSecret) {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message: "Set STRIPE_API_KEY and STRIPE_WEBHOOK_SECRET for the local test destination.",
      }),
    );
  }
  const loaded = yield* Effect.tryPromise({
    try: async () => {
      // Resolve the host's integration and peer SDK, not a bundled Stripe copy.
      const filename = resolve(process.cwd(), "synza-replay.ts");
      const jiti = createJiti(filename, { moduleCache: false, fsCache: false });
      return (await jiti.evalModule('export { replayStripeEvent } from "@synza/stripe";', {
        filename,
        async: true,
      })) as Pick<typeof import("@synza/stripe"), "replayStripeEvent">;
    },
    catch: () =>
      new SynzaError({
        code: "INVALID_INPUT",
        message: "Cannot load replayStripeEvent from the host-installed @synza/stripe package.",
      }),
  });
  if (typeof loaded.replayStripeEvent !== "function") {
    return yield* Effect.fail(
      new SynzaError({
        code: "INVALID_INPUT",
        message: "Cannot load replayStripeEvent from the host-installed @synza/stripe package.",
      }),
    );
  }
  yield* Effect.tryPromise({
    try: () =>
      loaded.replayStripeEvent({ apiKey, signingSecret, eventId: options.event, url: options.url }),
    catch: () =>
      new SynzaError({
        code: "WEBHOOK_DELIVERY",
        message:
          "Stripe replay failed. Check test credentials, event destination/API version, and local ingress.",
      }),
  });
  yield* Console.log("Local webhook acknowledged the event. Billing processing is separate.");
});
