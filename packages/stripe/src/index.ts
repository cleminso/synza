import { Effect } from "effect";

import { executePromise } from "synza/error";

import { previewCatalog as previewCatalogEffect } from "./catalog/preview.query.ts";
import { publishCatalog as publishCatalogEffect } from "./catalog/publish.command.ts";
import { reconcileCatalogRequest as reconcileCatalogRequestEffect } from "./catalog/reconcileRequest.command.ts";
import { subscribe as subscribeEffect } from "./subscription/subscribe.command.ts";
import { reconcileWebhookEvent as reconcileWebhookEventEffect } from "./webhook/reconcileEvent.command.ts";
import { replayStripeEventEffect } from "./webhook/replayEvent.ts";

export { stripePermissions } from "./jazz/stripe.permissions.ts";
export { stripeTables } from "./jazz/stripe.schema.ts";
export { stripe } from "./setup/stripe.plugin.ts";
export type { PublicationTables } from "./catalog/publication.storage.ts";
export type { SubscribeTables } from "./subscription/subscribe.command.ts";
export type { StripeProcessorTables as WebhookReconciliationTables } from "./setup/stripe.processor.ts";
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
