import { Effect } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { JazzBackend } from "jazz-tools/effect/backend";
import Stripe from "stripe";

import { app } from "../../src/jazz/managed-app/jazz.generated.ts";
import permissions from "../../src/jazz/managed-app/jazz.permissions.json";

export { app };

export async function billingStore() {
  const jazz = await createJazz({ app, permissions, store: memory() }).ready();
  const db = await Effect.runPromise(JazzBackend.fromJazz(jazz).authority);
  return { jazz, db, close: () => jazz.close() };
}

export type ProviderRequest = {
  readonly method: string;
  readonly path: string;
  readonly body: URLSearchParams;
  readonly requestId: string | null;
};

/** Only the SDK transport is replaced. Jazz and operation acceptance remain real. */
export function provider(respond: (request: ProviderRequest) => unknown) {
  const requests: ProviderRequest[] = [];
  const httpClient = Stripe.createFetchHttpClient(async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.body != null && typeof init.body !== "string") {
      throw new Error("Provider fixture requires an encoded string body.");
    }
    const request = {
      method: init?.method ?? "GET",
      path: new URL(url).pathname,
      body: new URLSearchParams(init?.body ?? ""),
      requestId: new Headers(init?.headers).get("idempotency-key"),
    };
    requests.push(request);
    const value =
      request.path === "/v1/account"
        ? { id: "acct_test" }
        : request.path === "/v1/balance"
          ? { livemode: false }
          : await respond(request);
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const stripeConfig = { httpClient, maxNetworkRetries: 0 };
  return {
    requests,
    stripeConfig,
    stripe: new Stripe("sk_test_local", stripeConfig),
  };
}

export const customerResult = (request: ProviderRequest) => ({
  id: "cus_test",
  livemode: false,
  metadata: {
    synza_customer_id: request.body.get("metadata[synza_customer_id]"),
    synza_customer_request_id: request.body.get("metadata[synza_customer_request_id]"),
  },
});
