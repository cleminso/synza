import Stripe from "stripe";

export function stripeClient(
  respond: (
    method: string,
    path: string,
    body: URLSearchParams,
    headers: Headers,
  ) => Response | Promise<Response>,
): Stripe {
  return new Stripe("sk_test_local", {
    maxNetworkRetries: 0,
    httpClient: Stripe.createFetchHttpClient(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      return respond(
        request.method,
        url.pathname,
        request.method === "GET" ? url.searchParams : new URLSearchParams(await request.text()),
        request.headers,
      );
    }),
  });
}
