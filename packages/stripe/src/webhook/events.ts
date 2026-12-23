/* Verify Stripe deliveries and route supported events. */
import { Effect } from "effect";

import type { Notify } from "synza/provider";

import { invoiceEvent } from "#invoice/provider.ts";
import { methodEvent } from "#payment-method/methods.ts";
import { purchaseEvent } from "#purchase/provider.ts";
import type { StripeContext } from "#setup/context.ts";

import { processWebhook, UnhandledWebhook } from "./processing.ts";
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
  const route = responsibility(event.type);
  if (route.kind === "ignore") return;
  const resource = yield* decodeResource(event.data.object).pipe(
    Effect.mapError(invalidResource(eventId)),
  );
  if (resource.object !== route.kind)
    return yield* new InvalidDelivery({
      reason: { _tag: "ResourceKind", eventId, expected: route.kind },
    });
  if (route.kind === "checkout.session" && resource.mode !== "payment") {
    if (resource.mode === "setup") return;
    if (resource.mode === "subscription") return yield* unsupported("subscription");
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
      return yield* unsupported(route.kind);
    case "checkout.session":
    case "payment_intent":
      yield* purchaseEvent(ctx, event, route.kind, resource.id);
      return;
  }

  // Keep prior receipts final. New lifecycle events must remain retryable.
  function unsupported(domain: "subscription" | "subscription_schedule") {
    return processWebhook(ctx.db, ctx.tables, event, resource.id, () =>
      Effect.fail(new UnhandledWebhook({ eventId, domain })),
    ).pipe(Effect.asVoid);
  }
});

// @lat: [[webhook#Supported events]]
function responsibility(type: string) {
  switch (type) {
    case "payment_intent.succeeded":
    case "payment_intent.payment_failed":
    case "payment_intent.canceled":
      return { kind: "payment_intent" } as const;
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
      return { kind: "checkout.session" } as const;
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.pending_update_applied":
    case "customer.subscription.pending_update_expired":
    case "customer.subscription.deleted":
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
      return { kind: "subscription" } as const;
    case "invoice.updated":
    case "invoice.finalized":
      return { kind: "invoice", operation: "observation" } as const;
    case "invoice.paid":
    case "invoice.payment_failed":
    case "invoice.voided":
    case "invoice.marked_uncollectible":
    case "invoice.payment_action_required":
    case "invoice.finalization_failed":
      return { kind: "invoice", operation: "lifecycle" } as const;
    case "customer.updated":
      return { kind: "customer" } as const;
    case "payment_method.attached":
    case "payment_method.updated":
    case "payment_method.automatically_updated":
    case "payment_method.detached":
      return { kind: "payment_method" } as const;
    case "subscription_schedule.updated":
    case "subscription_schedule.released":
    case "subscription_schedule.completed":
    case "subscription_schedule.canceled":
    case "subscription_schedule.aborted":
      return { kind: "subscription_schedule" } as const;
    default:
      return { kind: "ignore" } as const;
  }
}
