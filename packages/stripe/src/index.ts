import { Effect } from "effect";
import { publishCatalog as publishCatalogEffect } from "./catalog/publishCatalog.command.ts";
import { reconcileCatalogRequest as reconcileCatalogRequestEffect } from "./catalog/reconcileCatalogRequest.command.ts";
import { subscribe as subscribeEffect } from "./subscriptions/subscribe.command.ts";
import { SynzaError } from "synza/effect";

export { stripePermissions } from "./jazz/stripe.permissions.ts";
export { stripeTables } from "./jazz/stripe.schema.ts";
export type { PublicationTables } from "./catalog/catalogPublication.storage.ts";
export type { SubscribeTables, SubscriptionCallbacks } from "./subscriptions/subscribe.command.ts";
export type { PurchaseInput as SubscribeInput, SubscribeResult } from "synza/effect";

export async function subscribe(
  options: Parameters<typeof subscribeEffect>[0],
  input: Parameters<typeof subscribeEffect>[1],
) {
  return Effect.runPromise(subscribeEffect(options, input)).catch((error: unknown) => {
    throw error instanceof SynzaError
      ? error
      : new SynzaError({ code: "INTERNAL_ERROR", message: "The subscription operation failed." });
  });
}

export function publishCatalog(options: Parameters<typeof publishCatalogEffect>[0]) {
  return Effect.runPromise(publishCatalogEffect(options));
}

export function reconcileCatalogRequest(
  options: Parameters<typeof reconcileCatalogRequestEffect>[0],
) {
  return Effect.runPromise(reconcileCatalogRequestEffect(options));
}
