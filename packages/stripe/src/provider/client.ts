import { Clock, Effect } from "effect";
import Stripe from "stripe";

import { isWithinStripeRetryWindow } from "./requestPolicy.ts";

// @lat: [[stripe#Remote execution and local acceptance]]
// The transport runs before every SDK attempt, including retries after backoff.
// Each guarded client belongs to one frozen request; no shared deadline state.
export const makeStripeClient = Effect.fnUntraced(function* (
  key: string,
  config: Stripe.StripeConfig | undefined,
  request?: { readonly firstAttemptAt: Date | undefined },
) {
  const clock = yield* Clock.Clock;
  const firstAttemptAt = request?.firstAttemptAt;
  const transport = config?.httpClient ?? Stripe.createNodeHttpClient(config?.httpAgent);
  return new Stripe(key, {
    ...config,
    httpClient:
      request === undefined
        ? transport
        : {
            getClientName: () => transport.getClientName(),
            makeRequest: (...args) => {
              const now = clock.currentTimeMillisUnsafe();
              if (!isWithinStripeRetryWindow(firstAttemptAt, now)) {
                return Promise.reject(new Error("Stripe request deadline exceeded."));
              }
              return transport.makeRequest(...args);
            },
          },
  });
});
