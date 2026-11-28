import { Effect } from "effect";
import { publishCatalog as publishCatalogEffect } from "./catalog/publish.command.ts";
import { reconcileCatalogRequest as reconcileCatalogRequestEffect } from "./catalog/reconcileRequest.command.ts";
import { subscribe as subscribeEffect } from "./subscription/subscribe.command.ts";
import { executePromise } from "../../synza/src/error/executePromise.ts";

export { stripePermissions } from "./jazz/stripe.permissions.ts";
export { stripeTables } from "./jazz/stripe.schema.ts";
export { stripe } from "./setup/stripe.plugin.ts";
export type { PublicationTables } from "./catalog/publication.storage.ts";
export type { SubscribeTables } from "./subscription/subscribe.command.ts";
export type { SubscriptionCallbacks } from "../../synza/src/subscription/callbacks.service.ts";
export type { PurchaseInput as SubscribeInput, SubscribeResult } from "synza/effect";

export async function subscribe(
  options: Parameters<typeof subscribeEffect>[0],
  input: Parameters<typeof subscribeEffect>[1],
) {
  return executePromise(subscribeEffect(options, input), "The subscription operation failed.");
}

export function publishCatalog(options: Parameters<typeof publishCatalogEffect>[0]) {
  return Effect.runPromise(publishCatalogEffect(options));
}

export function reconcileCatalogRequest(
  options: Parameters<typeof reconcileCatalogRequestEffect>[0],
) {
  return Effect.runPromise(reconcileCatalogRequestEffect(options));
}
