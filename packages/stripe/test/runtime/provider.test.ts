import { Clock, Effect } from "effect";
import { describe, expect, it } from "vitest";

import { makeStripeClient } from "../../src/provider/client.ts";
import {
  isWithinStripeRetryWindow,
  stripeApiVersion,
  stripeRequestOptions,
} from "../../src/provider/requestPolicy.ts";

describe("provider lifetime", () => {
  it("checks the invocation clock before each original-request SDK attempt", async () => {
    let now = 1;
    let requests = 0;
    const client = await Effect.runPromise(
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        return yield* makeStripeClient(
          "sk_test_unused",
          {
            maxNetworkRetries: 0,
            httpClient: {
              getClientName: () => "test-provider",
              makeRequest: () => {
                requests++;
                return Promise.reject(new Error("Stopped at provider boundary."));
              },
            },
          },
          { firstAttemptAt: new Date(0) },
        ).pipe(
          Effect.provideService(
            Clock.Clock,
            Object.assign(Object.create(clock) as Clock.Clock, {
              currentTimeMillisUnsafe: () => now,
            }),
          ),
        );
      }),
    );
    await expect(client.customers.retrieve("cus_test")).rejects.toThrow();
    expect(requests).toBe(1);
    now = 24 * 60 * 60 * 1000;
    await expect(client.customers.retrieve("cus_test")).rejects.toThrow();
    expect(requests).toBe(1);
  });

  it("preserves pinned protocol and request-local retry bounds", () => {
    expect(stripeRequestOptions).toEqual({
      apiVersion: stripeApiVersion,
      maxNetworkRetries: 3,
    });
    expect(isWithinStripeRetryWindow(undefined, 1)).toBe(false);
    expect(isWithinStripeRetryWindow(new Date(2), 1)).toBe(false);
    expect(isWithinStripeRetryWindow(new Date(0), 24 * 60 * 60 * 1000)).toBe(false);
  });
});
