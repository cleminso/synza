/* Publish missing Stripe Prices and update Product display names independently. */
import { Effect, Redacted, Result } from "effect";

import { InvalidCatalog, billingTransaction, publicationFailure } from "synza/provider";
import type { Price, PaidOffer, CatalogProvider, ChoiceResult } from "synza/provider";

import type { StripeContext } from "#setup/context.ts";

import {
  ProductConflict,
  readPriceMappings,
  readVersionResources,
  reusePrices,
  acceptPriceMapping,
} from "./mappings.ts";
import { createPrice, createProduct, updateProductName } from "./requests.ts";

export function catalogProvider(ctx: StripeContext): CatalogProvider {
  return {
    publish: (offer) => publishPrices(ctx, offer),
    mappings: (tx, id) => readPriceMappings(tx, ctx.tables, id),
  };
}

// @lat: [[stripe#Catalog publication]]
export function validatePrice(planId: string, price: Price) {
  if (price.interval === "once") return;
  const max = price.interval === "month" ? 36 : 3;
  if (price.intervalCount > max)
    throw new InvalidCatalog({
      message: `Plan "${planId}": use an intervalCount from 1 to ${max} for ${price.interval} with Stripe.`,
    });
}

// @lat: [[stripe#Catalog publication#Interrupted push]]
const publishPrices = Effect.fnUntraced(function* (ctx: StripeContext, offer: PaidOffer) {
  const { db, tables, stripe: client, catalog } = ctx;
  const { planVersionId, name } = offer;

  let { choices, productId, rename } = yield* billingTransaction(db, (tx) =>
    reusePrices(tx, ctx, offer),
  );
  const id = productId ?? (yield* createProduct(client, name));
  const display = !productId
    ? { display: "synced" as const }
    : rename
      ? yield* updateProductName(client, productId, name)
      : undefined;

  let cause: Redacted.Redacted<unknown> | undefined;
  let established = productId !== undefined;
  let checked = false;
  for (let index = 0; index < choices.length; index++) {
    const price = choices[index];
    if (price.ready === true) continue;

    const result = yield* Effect.result(
      Effect.gen(function* () {
        const priceId = yield* createPrice(client, id, catalog.currency, price);
        yield* billingTransaction(db, (tx) =>
          acceptPriceMapping(tx, tables, offer, { productId: id, priceId, price }, established),
        );
      }),
    );
    if (Result.isSuccess(result)) {
      established = true;
      choices[index] = { ...price, ready: true };
      continue;
    }

    const error = result.failure;
    const { cause: detail, failure, reason } = publicationFailure(error);
    if (failure === "uncertain" || !cause) cause = detail ?? cause;
    choices[index] = { ...price, ready: "unknown", failure, reason };

    // One fresh read can also identify choices accepted by a competing publisher.
    // A later lost verdict remains unknown, never inferred from this earlier read.
    let conflict = error instanceof ProductConflict ? error : undefined;
    if (!checked) {
      checked = true;
      const recovery = yield* recheckPrices(ctx, planVersionId, choices);
      choices = recovery.choices;
      if (recovery.kind === "conflict") break;
      if (recovery.kind === "unavailable") cause ??= recovery.cause;
      else if (recovery.productId === id) established = true;
      else if (recovery.productId) conflict = new ProductConflict(planVersionId);
    }

    if (conflict) {
      const reason = conflict.message;
      for (let i = index + 1; i < choices.length; i++) {
        if (choices[i].ready !== true) choices[i] = { ...choices[i], failure: "failed", reason };
      }
      break;
    }
  }
  return { ...display, ...(cause && { cause }), choices };
});

const recheckPrices = Effect.fnUntraced(function* (
  { db, tables }: StripeContext,
  planVersionId: string,
  choices: ChoiceResult[],
) {
  const check = yield* Effect.result(
    billingTransaction(db, (tx) => readVersionResources(tx, tables, planVersionId, choices)),
  );
  if (Result.isSuccess(check)) return { kind: "confirmed", ...check.success } as const;
  if (check.failure._tag !== "MappingConflict")
    return { kind: "unavailable", choices, cause: Redacted.make(check.failure) } as const;

  for (const [i, choice] of choices.entries()) choices[i] = { ...choice, ready: "unknown" };
  return { kind: "conflict", choices } as const;
});
