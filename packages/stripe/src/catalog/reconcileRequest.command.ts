import { DateTime, Effect, Equal } from "effect";
import type { Jazz } from "jazz-tools/backend";
import type Stripe from "stripe";

import { billingTransaction } from "synza/jazz";

import { stripeRequestOptions, stripeApiVersion } from "#internal/stripeRequest.ts";
import type { RequestStep } from "#jazz/stripe.payloads.ts";

import {
  CatalogPublicationError,
  decodeRetainedRequests,
  ownedMapping,
  publicationDatabase,
  catalogDestination,
  stripeRead,
  type PublicationTables,
  type MappingInsert,
} from "./publication.storage.ts";
import { matchesStripePrice, type PriceTerms } from "./stripePriceTerms.provider.ts";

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
  const [mapping] = yield* db.all(mappings.where({ planVersionId }));
  const requests = yield* decodeRetainedRequests(mapping?.retainedRequests ?? null);
  const step = requests && findRecoverableStep(requests, requestId);
  if (
    !mapping?.publicationClaim ||
    mapping.publicationScope !== destination.scope ||
    !step ||
    step.accountId !== destination.accountId ||
    step.livemode !== destination.livemode ||
    step.method !== "POST" ||
    step.apiVersion !== stripeApiVersion ||
    (step.observedResourceId !== undefined && step.observedResourceId !== resourceId)
  ) {
    return yield* new CatalogPublicationError({
      code: "BLOCKED",
      message: "Original request evidence is missing or does not match.",
    });
  }
  const [version] = yield* db.all(
    app.synza_products.where({ id: planVersionId }).orderBy("version", "desc"),
  );
  const request = recoveryRequest(step, resourceId, version, mapping.stripeProductId);
  if (!request) return yield* invalidRecoveryEvidence();
  const checkpoint = yield* verifyRecoveredResource(stripe, request, {
    resourceId,
    requestId,
    planId: mapping.planId,
    livemode: destination.livemode,
  });
  const claim = mapping.publicationClaim;
  yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const row = yield* ownedMapping(tx, app, mapping.id, claim);
      const retained = row.retainedRequests ?? [];
      const current = findRecoverableStep(retained, requestId);
      if (!Equal.equals(current, step)) {
        return yield* new CatalogPublicationError({
          code: "BLOCKED",
          message: "The outstanding request changed during reconciliation.",
        });
      }
      const updatedAt = yield* DateTime.nowAsDate;
      const syncedAt = yield* DateTime.nowAsDate;
      const outcomeObservedAt = (yield* DateTime.nowAsDate).toISOString();
      const { parameters: _parameters, ...verifiedStep } = step;
      yield* tx.update(mappings, row.id, {
        ...checkpoint,
        publicationClaim: null,
        updatedAt,
        syncedAt,
        retainedRequests: retained.map((candidate) =>
          candidate.requestId === requestId
            ? {
                ...verifiedStep,
                outcome: "verifiedResult",
                observedResourceId: resourceId,
                outcomeObservedAt,
              }
            : candidate,
        ),
      } satisfies Partial<MappingInsert>);
    }),
  );
});

function findRecoverableStep(requests: readonly RequestStep[], requestId: string) {
  const matching = requests.filter((candidate) => candidate.requestId === requestId);
  const [step] = matching;
  // Best-effort capture can omit a later write. An older verified result
  // cannot prove that releasing the claim is safe.
  if (
    matching.length !== 1 ||
    step.outcome !== "unresolved" ||
    requests.some(
      (candidate) => candidate.requestId !== requestId && candidate.outcome === "unresolved",
    )
  )
    return;
  return step;
}

type RecoveryRequest =
  | { readonly kind: "product"; readonly name: string | undefined }
  | { readonly kind: "price"; readonly terms: PriceTerms };

function recoveryRequest(
  step: RequestStep,
  resourceId: string,
  version: PublicationTables["synza_products"]["_rowType"] | undefined,
  productId: string | null,
): RecoveryRequest | undefined {
  if (step.route === "/v1/prices") {
    if (
      !version ||
      version.amountMinor === null ||
      !version.currency ||
      !version.billingInterval ||
      !version.taxTreatment ||
      !productId
    )
      return;
    return {
      kind: "price",
      terms: {
        productId,
        amountMinor: version.amountMinor,
        currency: version.currency,
        interval: version.billingInterval,
        taxTreatment: version.taxTreatment,
      },
    };
  }
  if (
    step.route === "/v1/products" ||
    (step.targetResourceId === resourceId && step.route === `/v1/products/${resourceId}`)
  ) {
    const name = step.parameters?.name;
    return { kind: "product", name: typeof name === "string" ? name : undefined };
  }
}

function invalidRecoveryEvidence() {
  return new CatalogPublicationError({
    code: "INVALID_EVIDENCE",
    message: "Stripe resource does not prove the original request outcome.",
  });
}

const verifyRecoveredResource = Effect.fnUntraced(function* (
  stripe: Stripe,
  request: RecoveryRequest,
  identity: {
    readonly resourceId: string;
    readonly requestId: string;
    readonly planId: string;
    readonly livemode: boolean;
  },
) {
  const { resourceId, requestId, planId, livemode } = identity;
  const matchesIdentity = (resource: Stripe.Product | Stripe.Price) =>
    resource.id === resourceId &&
    resource.livemode === livemode &&
    resource.metadata?.synza_catalog_request === requestId &&
    resource.metadata?.synza_plan === planId;
  if (request.kind === "product") {
    const product = yield* stripeRead("Could not retrieve the original Stripe Product.", () =>
      stripe.products.retrieve(resourceId, {}, stripeRequestOptions),
    );
    if (
      product.deleted ||
      !product.active ||
      !matchesIdentity(product) ||
      request.name === undefined ||
      product.name !== request.name
    ) {
      return yield* invalidRecoveryEvidence();
    }
    return { stripeProductId: product.id };
  }
  const price = yield* stripeRead("Could not retrieve the original Stripe Price.", () =>
    stripe.prices.retrieve(resourceId, {}, stripeRequestOptions),
  );
  if (!matchesIdentity(price) || !(yield* matchesStripePrice(stripe, price, request.terms))) {
    return yield* invalidRecoveryEvidence();
  }
  return { stripePriceId: price.id };
});
