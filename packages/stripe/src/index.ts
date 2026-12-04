import { Effect } from "effect";

import { executePromise } from "synza/error";

import { previewCatalog as previewCatalogEffect } from "./catalog/publication.ts";
import { publishCatalog as publishCatalogEffect } from "./catalog/publication.ts";
import { reconcileCatalogRequest as reconcileCatalogRequestEffect } from "./catalog/recoverPublication.ts";
import { subscribe as subscribeEffect } from "./subscriptions/subscribe.ts";
import { reconcileWebhookEvent as reconcileWebhookEventEffect } from "./webhooks/maintain.ts";
import { replayStripeEventEffect } from "./webhooks/replay.ts";

export { stripePermissions } from "./jazz/stripe.permissions.ts";
export { stripeTables } from "./jazz/stripe.schema.ts";
export { stripe } from "./runtime/plugin.ts";
export type { PublicationTables } from "./catalog/publication.ts";
export type { SubscribeTables } from "./subscriptions/subscribe.ts";
export type { StripeProcessorTables as WebhookReconciliationTables } from "./webhooks/run.ts";
export type { SubscriptionCallbacks } from "synza/subscription";
export type { PurchaseInput as SubscribeInput, SubscribeResult } from "synza/subscription";

export async function subscribe(
  options: Parameters<typeof subscribeEffect>[0],
  input: Parameters<typeof subscribeEffect>[1],
) {
  return executePromise(subscribeEffect(options, input), "The subscription operation failed.");
}

export function reconcileWebhookEvent(
  options: Parameters<typeof reconcileWebhookEventEffect>[0],
  input: Parameters<typeof reconcileWebhookEventEffect>[1],
) {
  return executePromise(reconcileWebhookEventEffect(options, input), "Receipt maintenance failed.");
}

export function replayStripeEvent(options: Parameters<typeof replayStripeEventEffect>[0]) {
  return executePromise(replayStripeEventEffect(options), "Local webhook delivery failed.");
}

export function publishCatalog(options: Parameters<typeof publishCatalogEffect>[0]) {
  return Effect.runPromise(publishCatalogEffect(options));
}

export function previewCatalog(options: Parameters<typeof previewCatalogEffect>[0]) {
  return Effect.runPromise(previewCatalogEffect(options));
}

export function reconcileCatalogRequest(
  options: Parameters<typeof reconcileCatalogRequestEffect>[0],
) {
  return Effect.runPromise(reconcileCatalogRequestEffect(options));
}
