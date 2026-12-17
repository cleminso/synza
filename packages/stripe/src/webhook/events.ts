/* Verify Stripe deliveries and route supported events. */
import { Data, Effect, Redacted } from "effect";

import { acceptPayment } from "synza/provider";

import { invoiceObservations } from "#invoice/observation.ts";
import { verifyPayment } from "#purchase/provider.ts";
import { locate } from "#purchase/requests.ts";
import type { StripeContext } from "#setup/context.ts";
import { subscriptionEvents } from "#subscription/events.ts";

import { processWebhook } from "./processing.ts";
import { verifyDelivery, decodeResource, InvalidDelivery } from "./verification.ts";
import type { Delivery } from "./verification.ts";

type Context = StripeContext & {
  readonly webhook: {
    readonly secret: string;
    readonly account: string;
    readonly livemode: boolean;
  };
};

// @lat: [[webhookProcessing#Delivery verification]]
export const webhookRequest = Effect.fnUntraced(function* (ctx: Context, request: Request) {
  const signature = request.headers.get("Stripe-Signature") ?? "";
  const body = yield* Effect.tryPromise({
    try: async () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        await request.arrayBuffer(),
      ),
    catch: () => new InvalidDelivery({ reason: { _tag: "Body" } }),
  });
  yield* handleWebhook(ctx, body, signature);
});

// @lat: [[webhookProcessing#Delivery verification]]
export const handleWebhook = Effect.fnUntraced(function* (
  ctx: Context,
  body: string,
  signature: string,
) {
  const event = yield* verifyDelivery(ctx.stripe, ctx.webhook, body, signature);
  return yield* dispatchEvent(ctx, event);
});

// @lat: [[webhook#Supported events]]
const dispatchEvent = Effect.fnUntraced(function* (ctx: Context, event: Delivery) {
  const { db, tables, stripe: client } = ctx;
  const eventId = event.id;
  const route = responsibility(event.type);
  if (route.operation === "ignore") return;
  if (route.operation === "unhandled")
    return yield* new UnhandledWebhook({ eventId, domain: route.domain });
  const resource = yield* decodeResource(event.data.object).pipe(
    Effect.mapError(
      (cause) =>
        new InvalidDelivery({
          reason: { _tag: "ResourceShape", eventId, cause: Redacted.make(cause) },
        }),
    ),
  );
  if (resource.object !== route.kind)
    return yield* new InvalidDelivery({
      reason: { _tag: "ResourceKind", eventId, expected: route.kind },
    });
  if (route.operation === "lifecycle")
    return yield* new UnhandledWebhook({ eventId, domain: route.kind });
  const { invoiceEvent, displayInvoice } = invoiceObservations(db, tables);
  if (route.operation === "invoice")
    return yield* invoiceEvent(event, { object: route.kind, id: resource.id });
  const { startEvent } = subscriptionEvents(db, tables, client, displayInvoice, ctx.notify);
  if (route.operation === "start")
    return yield* startEvent(event, { object: route.kind, id: resource.id });
  const { kind } = route;
  if (kind === "checkout.session" && resource.mode !== "payment") {
    if (resource.mode === "subscription" && event.type === "checkout.session.completed")
      return yield* startEvent(event, { object: kind, id: resource.id });
    if (resource.mode === "subscription")
      return yield* new UnhandledWebhook({ eventId, domain: "subscription" });
    return yield* new InvalidDelivery({ reason: { _tag: "CheckoutMode", eventId } });
  }
  return yield* processWebhook(
    db,
    tables,
    event,
    { object: kind, id: resource.id },
    {
      read: locate(client, kind, resource.id).pipe(
        Effect.flatMap((source) => verifyPayment(ctx, source)),
      ),
      accept: (tx, evidence) => acceptPayment(tx, tables, evidence),
    },
  ).pipe(Effect.asVoid);
});

// @lat: [[webhook#Supported events]]
function responsibility(type: string) {
  switch (type) {
    case "payment_intent.succeeded":
    case "payment_intent.payment_failed":
    case "payment_intent.canceled":
      return { kind: "payment_intent", operation: "purchase" } as const;
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
    case "checkout.session.async_payment_failed":
      return { kind: "checkout.session", operation: "purchase" } as const;
    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return { kind: "subscription", operation: "start" } as const;
    case "customer.subscription.paused":
    case "customer.subscription.resumed":
    case "customer.subscription.pending_update_applied":
    case "customer.subscription.pending_update_expired":
      return { kind: "subscription", operation: "lifecycle" } as const;
    case "invoice.created":
    case "invoice.updated":
    case "invoice.finalized":
    case "invoice.deleted":
      return { kind: "invoice", operation: "invoice" } as const;
    case "invoice.paid":
    case "invoice.payment_failed":
    case "invoice.voided":
    case "invoice.marked_uncollectible":
    case "invoice.payment_action_required":
    case "invoice.finalization_failed":
      return { kind: "invoice", operation: "start" } as const;
    case "payment_method.attached":
    case "payment_method.updated":
    case "payment_method.automatically_updated":
    case "payment_method.detached":
      return { operation: "unhandled", domain: "payment method" } as const;
    case "subscription_schedule.updated":
    case "subscription_schedule.released":
    case "subscription_schedule.completed":
    case "subscription_schedule.canceled":
    case "subscription_schedule.aborted":
      return { operation: "unhandled", domain: "subscription schedule" } as const;
    default:
      return { operation: "ignore" } as const;
  }
}

class UnhandledWebhook extends Data.TaggedError("UnhandledWebhook")<{
  eventId: string;
  domain: string;
}> {}
