/* Create or reuse Stripe resources for the missing choices identified by Catalog. */
import { Effect } from "effect";

import { billingTransaction, InvalidCatalog, preparePlanSync } from "synza/provider";
import type { CatalogProvider, PaidOffer, Price } from "synza/provider";

import type { StripeContext } from "#setup/context.ts";

import { acceptMapping, previewMappings, readPriceMappings } from "./mappings.ts";
import { createPrice, createProduct, updateProductName } from "./requests.ts";

export function catalogProvider(ctx: Resources): CatalogProvider {
  return {
    mappings: (tx, id) => readPriceMappings(tx, ctx.tables, id),
    previewMappings: (tx, ids) => previewMappings(tx, ctx.tables, ids),
    syncPlan: (offer) => syncPlan(ctx, offer),
  };
}

// @lat: [[stripe#Catalog publication]]
export function validatePrice(id: string, price: Price) {
  if (price.interval === "once") return;
  const max = price.interval === "month" ? 36 : 3;
  if (price.intervalCount > max)
    throw new InvalidCatalog(
      `Plan ${id}: Stripe intervalCount must be 1 to ${max} for ${price.interval}`,
    );
}

// @lat: [[stripe#Catalog publication]]
const syncPlan = Effect.fnUntraced(function* (ctx: Resources, offer: PaidOffer) {
  const { db, tables, stripe } = ctx;
  const { planVersionId, name, currency } = offer;

  const { existing, rename, missing } = yield* preparePlanSync(ctx, offer, (tx, id) =>
    readPriceMappings(tx, tables, id),
  );

  const productId = existing?.productId ?? (yield* createProduct(stripe, name));
  const display =
    existing && rename ? yield* updateProductName(stripe, productId, name) : undefined;

  for (const { price, reuse } of missing) {
    yield* Effect.gen(function* () {
      const stripePriceId =
        reuse?.productId === productId
          ? reuse.providerPriceId
          : yield* createPrice(stripe, productId, currency, price);

      yield* billingTransaction(db, (tx) =>
        acceptMapping(tx, tables, planVersionId, productId, {
          ...price,
          providerPriceId: stripePriceId,
        }),
      );
    }).pipe(
      Effect.mapError((cause) => ({
        _tag: "ChoiceSyncFailed" as const,
        choice:
          price.interval === "once"
            ? { interval: price.interval }
            : { interval: price.interval, intervalCount: price.intervalCount },
        display,
        cause,
      })),
    );
  }

  return display;
});

type Resources = Pick<StripeContext, "db" | "tables" | "stripe">;
