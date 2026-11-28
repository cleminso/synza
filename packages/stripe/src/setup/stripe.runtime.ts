import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";
import { SynzaError } from "synza/effect";
import type { SubscriptionCallbacks } from "../../../synza/src/subscription/callbacks.service.ts";
import { stripeCustomerProvider } from "../customer/customer.binding.ts";
import { createStripeCustomerPortalSession } from "../customer/customerPortal.command.ts";
import { makeBillingReads, type BillingReadTables } from "../billing/billing.read.ts";
import { makePurchaseIntegration } from "../subscription/purchase.binding.ts";
import { makeStripeClient } from "../internal/stripeClient.ts";
import { stripeRequestOptions } from "../internal/stripeRequest.ts";
import { stripeDestination } from "../internal/stripeDestination.ts";
import { makeStripeWebhookIngress } from "../webhook/webhook.ingress.ts";
import { makeStripeProcessor, type StripeProcessorTables } from "./stripe.processor.ts";

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
export type StripeBillingOptions = {
  readonly db: JazzDb;
  readonly tables: StripeProcessorTables & BillingReadTables;
  readonly apiKey: string;
  readonly signingSecret: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
  readonly on?: SubscriptionCallbacks | undefined;
};

// Provider preparation does not open admission or bind replacement core commands.
export const prepareStripeBilling = Effect.fnUntraced(function* (options: StripeBillingOptions) {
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
  // @lat: [[provider#Dedicated integrations]]
  // Capture settings only. Guarded clients stay original-request-local.
  const captured = {
    db: options.db,
    tables: options.tables,
    apiKey: options.apiKey,
    stripeConfig: options.stripeConfig ? { ...options.stripeConfig } : undefined,
  };
  return {
    integration: {
      customerProvider: stripeCustomerProvider(captured),
      purchaseIntegration: makePurchaseIntegration(captured),
      billingReads: makeBillingReads(options.tables),
      createCustomerPortalSession: (customerRowId: string, returnUrl: string) =>
        createStripeCustomerPortalSession(
          { ...captured, livemode: destination.livemode },
          customerRowId,
          returnUrl,
        ),
    },
    processor: yield* makeStripeProcessor(options),
    handler: (request: Request) =>
      new URL(request.url).pathname === "/synza/webhook"
        ? ingress(request)
        : Effect.succeed(new Response(null, { status: 404 })),
  };
});
