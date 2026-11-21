import { Effect } from "effect";
import { publishCatalog as publishCatalogEffect } from "./catalog/publishCatalog.command.ts";
import { reconcileCatalogRequest as reconcileCatalogRequestEffect } from "./catalog/reconcileCatalogRequest.command.ts";

export { stripePermissions } from "./jazz/stripe.permissions.ts";
export { stripeTables } from "./jazz/stripe.schema.ts";
export type { PublicationTables } from "./catalog/catalogPublication.storage.ts";

export function publishCatalog(options: Parameters<typeof publishCatalogEffect>[0]) {
  return Effect.runPromise(publishCatalogEffect(options));
}

export function reconcileCatalogRequest(
  options: Parameters<typeof reconcileCatalogRequestEffect>[0],
) {
  return Effect.runPromise(reconcileCatalogRequestEffect(options));
}
