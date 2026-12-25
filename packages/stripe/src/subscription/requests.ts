/* Distinguish a single Stripe refusal from an uncertain subscription mutation. */
import { Data, Effect, Redacted } from "effect";
import Stripe from "stripe";

import { SubscriptionUnknown } from "synza/provider";
import type { CheckoutDestinations, RecurringPrice } from "synza/provider";

import { options, stripeError } from "#setup/protocol.ts";

import type { StartBinding } from "./start.ts";

// @lat: [[stripe#Remote execution and local acceptance]]
export const createStart = Effect.fnUntraced(function* (
  client: Stripe,
  binding: StartBinding,
  selected: RecurringPrice,
  destinations?: CheckoutDestinations,
) {
  const {
    id: selectionId,
    paymentRoute: route,
    stripeCustomerMapping: { stripeCustomerId },
  } = binding;
  const { providerPriceId: price, currency } = selected;
  const metadata = { synza_subscription_id: selectionId };
  if (route === "checkout" && !destinations)
    return yield* new StartUnknown({ field: "Checkout destinations" });

  // @lat: [[stripe#Payment route selection]]
  return yield* dispatchMutation<Stripe.Checkout.Session | Stripe.Subscription>(
    client,
    `subscription:${selectionId}`,
    (request) =>
      route === "checkout" && destinations
        ? client.checkout.sessions.create(
            {
              mode: "subscription",
              customer: stripeCustomerId,
              currency,
              client_reference_id: selectionId,
              subscription_data: { metadata },
              allowed_payment_method_types: ["card"],
              line_items: [{ price, quantity: 1 }],
              success_url: destinations.successUrl,
              cancel_url: destinations.cancelUrl,
            },
            request,
          )
        : client.subscriptions.create(
            {
              customer: stripeCustomerId,
              currency,
              metadata,
              items: [{ price, quantity: 1 }],
              collection_method: "charge_automatically",
              payment_behavior: "allow_incomplete",
              payment_settings: { payment_method_types: ["card"] },
              expand: ["latest_invoice.payments"],
            },
            request,
          ),
    ["customer", route === "checkout" ? "line_items[0][price]" : "items[0][price]"],
  ).pipe(
    Effect.mapError((cause) => new StartUnknown({ field: "create", cause: Redacted.make(cause) })),
  );
});

// @lat: [[stripe#Remote execution and local acceptance]]
export function createSchedule(client: Stripe, stripeSubscriptionId: string, selectionId: string) {
  return Effect.tryPromise({
    try: () =>
      client.subscriptionSchedules.create(
        { from_subscription: stripeSubscriptionId },
        { ...options, idempotencyKey: `attach:${selectionId}` },
      ),
    catch: (cause) => unknownOutcome(stripeError(cause)),
  });
}

export function updateSchedule(
  client: Stripe,
  scheduleId: string,
  params: Stripe.SubscriptionScheduleUpdateParams,
  key: string,
) {
  return dispatchMutation(
    client,
    key,
    (request) =>
      client.subscriptionSchedules.update(
        scheduleId,
        { ...params, expand: ["subscription"] },
        { ...request, maxNetworkRetries: 0 },
      ),
    ["phases[1][items][0][price]"],
  ).pipe(Effect.mapError(unknownOutcome));
}

// @lat: [[boundaries#Failures and diagnostics]]
export const unknownOutcome = (cause: unknown) =>
  new SubscriptionUnknown({ cause: Redacted.make(cause) });

// @lat: [[stripe#Remote execution and local acceptance]]
export function dispatchMutation<A>(
  client: Stripe,
  idempotencyKey: string,
  send: (request: Stripe.RequestOptions) => Promise<A>,
  refusal: "parameter_invalid_empty" | readonly string[],
) {
  return Effect.tryPromise({
    async try() {
      // The SDK retries closed connections even with maxNetworkRetries set to zero.
      let attempts = 0;
      const count = (event: Stripe.RequestEvent) => {
        if (event.idempotency_key === idempotencyKey) attempts++;
      };
      client.on("request", count);
      try {
        return await send({ ...options, idempotencyKey });
      } catch (error) {
        if (
          attempts === 1 &&
          error instanceof Stripe.errors.StripeInvalidRequestError &&
          (refusal === "parameter_invalid_empty"
            ? error.statusCode === 400 && error.code === refusal
            : (error.statusCode === 400 || error.statusCode === 404) &&
              error.code === "resource_missing" &&
              error.param &&
              refusal.includes(error.param))
        )
          return null;
        throw error;
      } finally {
        client.off("request", count);
      }
    },
    catch: stripeError,
  });
}

export class StartUnknown extends Data.TaggedError("StartUnknown")<{
  readonly field: string;
  readonly failureCode?: "PROVIDER_READ" | "INVALID_EVIDENCE" | "ATTRIBUTION";
  readonly blocksActivation?: boolean;
  readonly cause?: Redacted.Redacted<unknown> | undefined;
  readonly sessionId?: string | undefined;
  readonly stripeSubscriptionId?: string | undefined;
  readonly stripeInvoiceId?: string | undefined;
}> {}
