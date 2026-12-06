import { Effect, Equal } from "effect";
import type { Jazz } from "jazz-tools/backend";
import type Stripe from "stripe";

import { billingTransaction } from "synza/jazz";

import { stripeRequestOptions } from "#provider/requestPolicy.ts";

import {
  CatalogPublicationError,
  ownedMapping,
  publicationDatabase,
  catalogDestination,
  stripeRead,
  type PublicationTables,
  type MappingInsert,
  clearPublicationAction,
  readPublicationAction,
} from "./publication.ts";
import { matchesStripePrice } from "./terms.ts";

// @lat: [[stripeExecution#Completion and recovery#Catalog recovery limits]]
// The operator stops the former publisher first. Reconciliation only reads Stripe.
export const reconcileCatalogRequest = Effect.fnUntraced(function* (options: {
  readonly jazz: Jazz;
  readonly app: PublicationTables;
  readonly stripe: Stripe;
  readonly planVersionId: string;
  readonly requestId: string;
  readonly resourceId: string;
}) {
  const { app, jazz, stripe, planVersionId, requestId, resourceId } = options;
  const db = yield* publicationDatabase(jazz);
  const destination = yield* catalogDestination(stripe);
  const mappings = app.synza_stripe_product;
  const found = yield* db.all(mappings.where({ planVersionId }));
  const [mapping] = found;
  const step = mapping
    ? yield* Effect.try({
        try: () => readPublicationAction(mapping),
        catch: invalidRecoveryEvidence,
      })
    : undefined;
  if (
    found.length !== 1 ||
    !mapping?.publicationClaim ||
    mapping.publicationScope !== destination.scope ||
    !step ||
    step.requestId !== requestId
  ) {
    return yield* new CatalogPublicationError({
      code: "BLOCKED",
      message: "Original request evidence is missing or does not match.",
    });
  }
  const [version] = yield* db.all(app.synza_products.where({ id: planVersionId }));
  if (!version || version.planId !== mapping.planId) return yield* invalidRecoveryEvidence();
  const checkpoint = yield* Effect.gen(function* () {
    const matchesIdentity = (resource: Stripe.Product | Stripe.Price) =>
      resource.id === resourceId &&
      resource.livemode === destination.livemode &&
      resource.metadata?.synza_catalog_request === requestId &&
      resource.metadata?.synza_plan === mapping.planId;
    if (step.phase === "price") {
      if (
        version.amountMinor === null ||
        !version.currency ||
        !version.billingInterval ||
        !version.taxTreatment ||
        !mapping.stripeProductId
      )
        return yield* invalidRecoveryEvidence();
      const price = yield* stripeRead("Could not retrieve the original Stripe Price.", () =>
        stripe.prices.retrieve(resourceId, {}, stripeRequestOptions),
      );
      if (
        !matchesIdentity(price) ||
        !(yield* matchesStripePrice(stripe, price, {
          productId: mapping.stripeProductId,
          amountMinor: version.amountMinor,
          currency: version.currency,
          interval: version.billingInterval,
          taxTreatment: version.taxTreatment,
        }))
      )
        return yield* invalidRecoveryEvidence();
      return { stripePriceId: price.id };
    }
    if (mapping.stripeProductId !== null && mapping.stripeProductId !== resourceId)
      return yield* invalidRecoveryEvidence();
    const product = yield* stripeRead("Could not retrieve the original Stripe Product.", () =>
      stripe.products.retrieve(resourceId, {}, stripeRequestOptions),
    );
    if (
      product.deleted ||
      !product.active ||
      !matchesIdentity(product) ||
      step.productName == null ||
      product.name !== step.productName
    )
      return yield* invalidRecoveryEvidence();
    return { stripeProductId: product.id };
  });
  const claim = mapping.publicationClaim;
  yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const row = yield* ownedMapping(tx, app, mapping.id, claim);
      const current = row.action;
      if (
        !Equal.equals(current, step) ||
        row.publicationScope !== mapping.publicationScope ||
        row.planId !== mapping.planId ||
        row.planVersionId !== mapping.planVersionId ||
        row.stripeProductId !== mapping.stripeProductId
      ) {
        return yield* new CatalogPublicationError({
          code: "BLOCKED",
          message: "The outstanding request changed during reconciliation.",
        });
      }
      yield* tx.update(mappings, row.id, {
        ...checkpoint,
        publicationClaim: null,
        ...clearPublicationAction,
      } satisfies Partial<MappingInsert>);
    }),
  );
});

function invalidRecoveryEvidence() {
  return new CatalogPublicationError({
    code: "INVALID_EVIDENCE",
    message: "Stripe resource does not prove the original request outcome.",
  });
}
