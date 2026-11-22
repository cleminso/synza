import Stripe from "stripe";
import { catalogRequestOptions } from "../internal/stripeRequest.ts";
import type { RequestStep } from "../jazz/stripe.payloads.ts";

const retryWindowMs = 24 * 60 * 60 * 1000;

export const customerRequestOptions = catalogRequestOptions;

// @lat: [[stripe#Remote execution and local acceptance]]
// The transport runs before every SDK attempt, including retries after backoff.
// Each guarded client belongs to one frozen request; no shared deadline state.
export function customerStripeClient(
  key: string,
  config: Stripe.StripeConfig | undefined,
  request?: RequestStep,
) {
  const origin = Date.parse(request?.firstAttemptAt ?? "");
  const transport = config?.httpClient ?? Stripe.createNodeHttpClient(config?.httpAgent);
  return new Stripe(key, {
    ...config,
    httpClient:
      request === undefined
        ? transport
        : {
            getClientName: () => transport.getClientName(),
            makeRequest: (...args) => {
              const now = Date.now();
              if (!Number.isFinite(origin) || now < origin || now >= origin + retryWindowMs) {
                return Promise.reject(new Error("Stripe request deadline exceeded."));
              }
              return transport.makeRequest(...args);
            },
          },
  });
}
