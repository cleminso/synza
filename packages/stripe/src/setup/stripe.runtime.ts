import { Effect } from "effect";
import { SynzaError } from "synza/effect";
import { bindSynzaOperations } from "../../../synza/src/setup/createSynza.ts";
import { startSynzaRuntime } from "../../../synza/src/setup/synza.runtime.ts";
import { makeStripeClient } from "../internal/stripeClient.ts";
import { stripeRequestOptions } from "../internal/stripeRequest.ts";
import { stripeDestination } from "../internal/stripeDestination.ts";
import { makeStripeWebhookIngress } from "../webhook/webhook.ingress.ts";
import { bindStripeIntegration } from "./stripe.binding.ts";
import { makeStripeProcessor } from "./stripe.processor.ts";

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
// Internal assembly over an initialized, schema-compatible billing context.
// The enclosing initializer owns storage; this scope owns only processing.
export const startStripeBilling = Effect.fnUntraced(function* (
  options: Parameters<typeof bindStripeIntegration>[0] &
    Parameters<typeof makeStripeProcessor>[0] & {
      readonly signingSecret: string;
      readonly tables: Parameters<typeof bindSynzaOperations>[0]["context"]["tables"];
      readonly returnUrlBase?: string | undefined;
      readonly approvedReturnOrigins: readonly string[];
    },
) {
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(
      () =>
        new SynzaError({
          code: "SERVICE_UNAVAILABLE",
          message: "Stripe destination could not be verified.",
        }),
    ),
  );
  const ingress = makeStripeWebhookIngress({ ...options, destination });
  const processor = yield* makeStripeProcessor(options);
  const runtime = yield* startSynzaRuntime(processor);
  return bindSynzaOperations({
    context: { db: options.db, tables: options.tables },
    integration: bindStripeIntegration(options),
    on: options.on,
    returnUrlBase: options.returnUrlBase,
    approvedReturnOrigins: options.approvedReturnOrigins,
    runtime,
    handler: (request) =>
      new URL(request.url).pathname === "/synza/webhook"
        ? ingress(request)
        : Effect.succeed(new Response(null, { status: 404 })),
  });
});
