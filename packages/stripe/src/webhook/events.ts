/* Verify Stripe deliveries and route supported events. */
import { Effect } from "effect";

import type { Notify } from "synza/provider";

import { invoiceEvent } from "#invoice/provider.ts";
import { methodEvent } from "#payment-method/observations.ts";
import { purchaseEvent } from "#purchase/provider.ts";
import type { StripeContext } from "#setup/context.ts";
import { subscriptionEvent } from "#subscription/events.ts";

import {
  verifyDelivery,
  decodeResource,
  InvalidDelivery,
  invalidResource,
} from "./verification.ts";
import type { WebhookConfig } from "./verification.ts";

// @lat: [[webhookProcessing#Delivery verification]]
export const webhookRequest = Effect.fnUntraced(function* (
  ctx: StripeContext,
  webhook: WebhookConfig,
  request: Request,
  notify: Notify,
) {
  const signature = request.headers.get("Stripe-Signature") ?? "";
  const body = yield* Effect.tryPromise({
    try: async () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await request.arrayBuffer(),
      ),
    catch: () => new InvalidDelivery({ reason: { _tag: "Body" } }),
  });
  const event = yield* verifyDelivery(ctx.stripe, webhook, body, signature);

  // @lat: [[webhook#Supported events]]
  const eventId = event.id;
  const route = routes.get(event.type);
  if (!route) return;
  const resource = yield* decodeResource(event.data.object).pipe(
    Effect.mapError(invalidResource(eventId)),
  );
  if (resource.object !== route.kind)
    return yield* new InvalidDelivery({
      reason: { _tag: "ResourceKind", eventId, expected: route.kind },
    });
  if (route.kind === "checkout.session" && resource.mode !== "payment") {
    if (resource.mode === "setup") return;
    if (resource.mode === "subscription")
      return yield* subscriptionEvent(ctx, event, resource.id, notify);
    return yield* new InvalidDelivery({ reason: { _tag: "CheckoutMode", eventId } });
  }

  switch (route.kind) {
    case "customer":
    case "payment_method":
      return yield* methodEvent(ctx, event, resource.id);
    case "invoice":
      return yield* invoiceEvent(ctx, event, resource.id, route.operation, notify);
    case "subscription":
    case "subscription_schedule":
      return yield* subscriptionEvent(ctx, event, resource.id, notify);
    case "checkout.session":
    case "payment_intent":
      yield* purchaseEvent(ctx, event, route.kind, resource.id, notify);
      return;
  }
});

// @lat: [[webhook#Supported events]]
const routes = new Map(
  Object.entries({
    "payment_intent.succeeded": { kind: "payment_intent" },
    "payment_intent.payment_failed": { kind: "payment_intent" },
    "payment_intent.canceled": { kind: "payment_intent" },
    "checkout.session.completed": { kind: "checkout.session" },
    "checkout.session.async_payment_succeeded": { kind: "checkout.session" },
    "checkout.session.async_payment_failed": { kind: "checkout.session" },
    "customer.subscription.created": { kind: "subscription" },
    "customer.subscription.updated": { kind: "subscription" },
    "customer.subscription.pending_update_applied": { kind: "subscription" },
    "customer.subscription.pending_update_expired": { kind: "subscription" },
    "customer.subscription.deleted": { kind: "subscription" },
    "customer.subscription.paused": { kind: "subscription" },
    "customer.subscription.resumed": { kind: "subscription" },
    "invoice.updated": { kind: "invoice", operation: "observation" },
    "invoice.finalized": { kind: "invoice", operation: "observation" },
    "invoice.paid": { kind: "invoice", operation: "lifecycle" },
    "invoice.payment_failed": { kind: "invoice", operation: "lifecycle" },
    "invoice.voided": { kind: "invoice", operation: "lifecycle" },
    "invoice.marked_uncollectible": { kind: "invoice", operation: "lifecycle" },
    "invoice.payment_action_required": { kind: "invoice", operation: "lifecycle" },
    "invoice.finalization_failed": { kind: "invoice", operation: "lifecycle" },
    "customer.updated": { kind: "customer" },
    "payment_method.attached": { kind: "payment_method" },
    "payment_method.updated": { kind: "payment_method" },
    "payment_method.automatically_updated": { kind: "payment_method" },
    "payment_method.detached": { kind: "payment_method" },
    "subscription_schedule.updated": { kind: "subscription_schedule" },
    "subscription_schedule.released": { kind: "subscription_schedule" },
    "subscription_schedule.completed": { kind: "subscription_schedule" },
    "subscription_schedule.canceled": { kind: "subscription_schedule" },
    "subscription_schedule.aborted": { kind: "subscription_schedule" },
  } as const),
);

export const supportedEvents = Object.freeze([...routes.keys()]);
