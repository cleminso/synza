import { randomUUID } from "node:crypto";

import { Clock, DateTime, Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { retainCatalogVersions, type RetainedPlanVersion } from "synza/catalog";
import { billingTransaction } from "synza/jazz";

import { pendingActionChanges } from "#internal/pendingAction.ts";
import {
  stripeRequestOptions,
  isWithinStripeRetryWindow,
  stripeApiVersion,
} from "#internal/stripeRequest.ts";
import { completeListEffect } from "#internal/stripeResource.ts";

import { prepareCatalog, type CatalogInputs } from "./prepare.ts";
import {
  acceptStripeReadyVersions,
  CatalogPublicationError,
  claimPublication,
  ownedMapping,
  stripeRead,
  type Destination,
  type MappingInsert,
  type PublicationTables,
} from "./publication.storage.ts";
import { clearPublicationAction, type PublicationAction } from "./publicationAction.model.ts";
import { matchesStripePrice, type PriceTerms } from "./stripePriceTerms.provider.ts";

// @lat: [[stripe#Catalog publication]]
export const publishCatalog = Effect.fnUntraced(function* (options: CatalogInputs) {
  const { app, stripe } = options;
  const { db, plans, currency, destination, taxTreatment } = yield* prepareCatalog(options);
  const versions = yield* retainCatalogVersions(db, app, { plans, currency, taxTreatment });
  if (destination && taxTreatment) {
    for (const [index, plan] of plans.entries()) {
      if (!plan.price) continue;
      yield* publishPaidVersion(
        db,
        app,
        stripe,
        destination,
        versions[index],
        plan.name ?? plan.id,
        {
          amountMinor: plan.price.amountMinor,
          interval: plan.price.interval,
          currency,
          taxTreatment,
        },
      );
    }
  }
  return yield* acceptStripeReadyVersions(db, app, versions, destination?.scope);
});

type FixedTerms = Omit<PriceTerms, "productId">;

type Publication = {
  readonly db: JazzDb;
  readonly app: PublicationTables;
  readonly stripe: Stripe;
  readonly destination: Destination;
  readonly planId: string;
  readonly claim: string;
  readonly mappingId: string;
  readonly productId: string | undefined;
  readonly priceId: string | null;
  readonly verified: boolean;
};

type MappingUpdate = {
  readonly stripeProductId?: string;
  readonly stripePriceId?: string;
  readonly publicationClaim?: null;
  readonly mappingVerifiedAt?: Date;
  readonly syncedAt?: Date;
};

const publishPaidVersion = Effect.fnUntraced(function* (
  db: JazzDb,
  app: PublicationTables,
  stripe: Stripe,
  destination: Destination,
  version: RetainedPlanVersion,
  name: string,
  terms: FixedTerms,
) {
  const claim = randomUUID();
  const mapping = yield* claimPublication(db, app, version, destination.scope, claim);
  const publication = { db, app, stripe, destination, planId: version.planId, claim, ...mapping };
  // Finish Product work before Price reuse; shared Prices still need exact-version mappings.
  const product = yield* ensureProduct(publication, name);
  const price = yield* ensurePrice(publication, product.id, terms);
  yield* acceptVerifiedMapping(publication, price.id);
});

// @lat: [[stripeExecution#Completion and recovery]]
// A pending action occupies the only slot; another request cannot replace its recovery evidence.
function checkpoint(
  publication: Publication,
  update: MappingUpdate,
  action?: PublicationAction | null,
) {
  const { db, app, mappingId, claim } = publication;
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const row = yield* ownedMapping(tx, app, mappingId, claim);
      if (action && row.action && row.action.requestId !== action.requestId)
        return yield* new CatalogPublicationError({
          code: "BLOCKED",
          message: "An earlier publication action remains unresolved.",
        });
      yield* tx.update(app.synza_stripe_product, mappingId, {
        ...update,
        ...(action === null
          ? clearPublicationAction
          : action
            ? {
                ...pendingActionChanges(action),
                pendingActionKind: action.kind,
                pendingProductName: action.productName,
                pendingResultId: action.resultId,
              }
            : {}),
        updatedAt: yield* DateTime.nowAsDate,
      } satisfies Partial<MappingInsert>);
    }),
  );
}

function releaseClaim(publication: Publication) {
  return checkpoint(publication, { publicationClaim: null }, null);
}

const acceptVerifiedMapping = Effect.fnUntraced(function* (
  publication: Publication,
  priceId: string,
) {
  return yield* checkpoint(
    publication,
    {
      stripePriceId: priceId,
      mappingVerifiedAt: yield* DateTime.nowAsDate,
      syncedAt: yield* DateTime.nowAsDate,
      publicationClaim: null,
    },
    null,
  );
});

const writeStripeCatalog = Effect.fnUntraced(function* <
  Resource extends { id: string; livemode: boolean },
  Params extends Record<string, unknown>,
  VerificationError,
>(
  publication: Publication,
  operation: {
    readonly route: string;
    readonly params: Params;
    readonly send: (params: Params, options: Stripe.RequestOptions) => Promise<Resource>;
    readonly verify: (resource: Resource) => Effect.Effect<boolean, VerificationError>;
    readonly record: (resource: Resource) => MappingUpdate;
    readonly targetResourceId?: string | undefined;
  },
) {
  const { db, app, destination, planId, mappingId, claim } = publication;
  const requestId = randomUUID();
  const requestParameters = {
    ...operation.params,
    metadata: { synza_catalog_request: requestId, synza_plan: planId },
  };
  const step: PublicationAction = {
    requestId,
    outcome: "unresolved",
    kind:
      operation.route === "/v1/prices"
        ? "createPrice"
        : operation.targetResourceId
          ? "updateProduct"
          : "createProduct",
    productName:
      "name" in operation.params && typeof operation.params.name === "string"
        ? operation.params.name
        : null,
    resultId: null,
    apiVersion: stripeApiVersion,
    recipeVersion: 1,
    firstAttemptAt: yield* DateTime.nowAsDate,
    senderFinishedAt: null,
  };
  // @lat: [[stripeExecution#Completion and recovery#Catalog recovery limits]]
  // Ownership is mandatory; request context capture is best-effort.
  yield* Effect.ignore(checkpoint(publication, {}, step));
  yield* billingTransaction(db, (tx) => ownedMapping(tx, app, mappingId, claim));
  // Jazz waits can exhaust the window. Supplied-client SDK retries are an
  // accepted limitation: this boundary check cannot constrain those attempts.
  if (!isWithinStripeRetryWindow(step.firstAttemptAt, yield* Clock.currentTimeMillis)) {
    return yield* new CatalogPublicationError({
      code: "BLOCKED",
      message:
        "Stripe request is outside its original retry window. Reconcile before publishing again.",
    });
  }
  const sent = yield* Effect.result(
    Effect.tryPromise({
      try: () =>
        operation.send(requestParameters, { ...stripeRequestOptions, idempotencyKey: requestId }),
      // A final response cannot rule out effects from an earlier SDK attempt.
      catch: (cause) =>
        new CatalogPublicationError({
          code: "BLOCKED",
          message: `Unknown Stripe outcome for request ${requestId}. Reconcile before publishing again.`,
          cause,
        }),
    }),
  );
  const stopped = { ...step, senderFinishedAt: yield* DateTime.nowAsDate };
  yield* Effect.ignore(checkpoint(publication, {}, stopped));
  const resource = yield* Effect.fromResult(sent);
  yield* checkpoint(publication, {}, { ...stopped, resultId: resource.id });
  if (
    typeof resource.id !== "string" ||
    resource.id.length === 0 ||
    resource.livemode !== destination.livemode ||
    !(yield* operation.verify(resource))
  ) {
    return yield* new CatalogPublicationError({
      code: "INVALID_EVIDENCE",
      message: "Stripe returned unexpected catalog terms.",
    });
  }
  yield* checkpoint(
    publication,
    { ...operation.record(resource), syncedAt: yield* DateTime.nowAsDate },
    null,
  );
  return resource;
});

const ensureProduct = Effect.fnUntraced(function* (publication: Publication, name: string) {
  const { stripe, destination, productId } = publication;
  const existing = productId
    ? yield* Effect.onError(
        stripeRead("Could not retrieve the Stripe Product.", () =>
          stripe.products.retrieve(productId, {}, stripeRequestOptions),
        ),
        () => Effect.ignore(releaseClaim(publication)),
      )
    : undefined;
  if (
    existing &&
    (existing.deleted ||
      !existing.active ||
      existing.livemode !== destination.livemode ||
      existing.id !== productId)
  ) {
    yield* releaseClaim(publication);
    return yield* new CatalogPublicationError({
      code: "INVALID_EVIDENCE",
      message: "The mapped Stripe Product is not usable.",
    });
  }
  if (existing?.name === name) {
    yield* checkpoint(publication, {
      stripeProductId: existing.id,
      syncedAt: yield* DateTime.nowAsDate,
    });
    return existing;
  }
  return yield* writeStripeCatalog(publication, {
    route: productId ? `/v1/products/${productId}` : "/v1/products",
    params: { name },
    send: (params, request) =>
      productId
        ? stripe.products.update(productId, params, request)
        : stripe.products.create(params, request),
    verify: (value) =>
      Effect.succeed(value.active && value.name === name && (!productId || value.id === productId)),
    record: (value) => ({ stripeProductId: value.id }),
    targetResourceId: productId,
  });
});

const findMatchingPrice = Effect.fnUntraced(function* (
  publication: Publication,
  priceTerms: FixedTerms & { productId: string },
) {
  const { stripe, destination, priceId, verified } = publication;
  if (priceId) {
    const retained = yield* stripeRead("Could not retrieve the mapped Stripe Price.", () =>
      stripe.prices.retrieve(priceId, {}, stripeRequestOptions),
    );
    if (
      retained.livemode === destination.livemode &&
      (yield* matchesStripePrice(stripe, retained, priceTerms))
    ) {
      return retained;
    }
  }
  // @lat: [[stripe#Catalog publication]]
  // Do not silently replace an accepted mapping when its remote terms stop matching.
  if (verified) {
    return yield* new CatalogPublicationError({
      code: "INVALID_EVIDENCE",
      message: "The verified Stripe Price no longer matches. The retained mapping was not changed.",
    });
  }
  const candidates = yield* completeListEffect(() =>
    stripe.prices.list(
      { product: priceTerms.productId, active: true, type: "recurring", limit: 100 },
      stripeRequestOptions,
    ),
  ).pipe(
    Effect.mapError(
      (cause) =>
        new CatalogPublicationError({
          code: "STRIPE_READ",
          message: "Could not list Stripe Prices.",
          cause,
        }),
    ),
  );
  for (const candidate of candidates) {
    if (
      candidate.livemode === destination.livemode &&
      (yield* matchesStripePrice(stripe, candidate, priceTerms))
    ) {
      return candidate;
    }
  }
});

const ensurePrice = Effect.fnUntraced(function* (
  publication: Publication,
  productId: string,
  terms: FixedTerms,
) {
  const priceTerms = { ...terms, productId };
  const { stripe } = publication;
  const matching = yield* Effect.onError(findMatchingPrice(publication, priceTerms), () =>
    Effect.ignore(releaseClaim(publication)),
  );
  if (matching) return matching;
  return yield* writeStripeCatalog(publication, {
    route: "/v1/prices",
    params: {
      product: productId,
      currency: terms.currency,
      unit_amount: Number(terms.amountMinor),
      recurring: { interval: terms.interval },
      tax_behavior: terms.taxTreatment,
    },
    send: (params, request) => stripe.prices.create(params, request),
    verify: (value) => matchesStripePrice(stripe, value, priceTerms),
    record: (value) => ({ stripePriceId: value.id }),
  });
});
