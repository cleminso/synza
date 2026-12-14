import Stripe from "stripe";

export function stripeClient(
  respond: (method: string, path: string, body: URLSearchParams) => Response | Promise<Response>,
): Stripe {
  return new Stripe("sk_test_local", {
    maxNetworkRetries: 0,
    httpClient: Stripe.createFetchHttpClient(async (input, init) => {
      const request = new Request(input, init);
      return respond(
        request.method,
        new URL(request.url).pathname,
        new URLSearchParams(await request.text()),
      );
    }),
  });
}
