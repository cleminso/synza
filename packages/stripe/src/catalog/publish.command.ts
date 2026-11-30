import { randomUUID } from "node:crypto";

import { Clock, DateTime, Effect } from "effect";
import type { Jazz } from "jazz-tools/backend";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { PlanDeclaration } from "synza/catalog";
import {
  retainCatalogVersions,
  validateCatalog,
  validateRetainedFeatures,
  type RetainedPlanVersion,
} from "synza/catalog";
import { billingTransaction } from "synza/jazz";

import {
  stripeRequestOptions,
  isWithinStripeRetryWindow,
  stripeApiVersion,
} from "#internal/stripeRequest.ts";
import { completeListEffect } from "#internal/stripeResource.ts";
import type { RequestStep } from "#jazz/stripe.payloads.ts";

import {
  acceptStripeReadyVersions,
  CatalogPublicationError,
  claimPublication,
  ownedMapping,
  publicationDatabase,
  catalogDestination,
  stripeRead,
  type Destination,
  type MappingInsert,
  type PublicationTables,
} from "./publication.storage.ts";
import {
  matchesStripePrice,
  resolveStripeTaxTreatment,
  type PriceTerms,
} from "./stripePriceTerms.provider.ts";

type Inputs = {
  readonly jazz: Jazz;
  readonly app: PublicationTables;
  readonly stripe: Stripe;
  readonly plans: readonly PlanDeclaration[];
  readonly currency?: "usd" | "eur";
  readonly taxTreatment?: "inclusive" | "exclusive";
};

// @lat: [[stripe#Catalog publication]]
export const publishCatalog = Effect.fnUntraced(function* (options: Inputs) {
  const { jazz, app, stripe, currency = "usd" } = options;
  const plans = [...options.plans];
  yield* Effect.try({
    try: () => {
      validateCatalog(plans);
      if (currency !== "usd" && currency !== "eur") throw new Error("Invalid catalog currency.");
    },
    catch: (cause) =>
      new CatalogPublicationError({
        code: "SETUP",
        message: "Invalid catalog declarations.",
        cause,
      }),
  });
  const db = yield* publicationDatabase(jazz);
  const paid = plans.some((plan) => plan.price !== undefined);
  // @lat: [[catalog#Catalog validation]]
  // Reject existing conflicts before Stripe reads. Retention rechecks under its own transaction.
  if (paid) yield* validateRetainedFeatures(db, app, plans);
  const destination = paid ? yield* catalogDestination(stripe) : undefined;
  const taxTreatment = destination
    ? yield* resolveStripeTaxTreatment(stripe, currency, options.taxTreatment)
    : undefined;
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
// Keep other unresolved requests; replacing one step must not erase their recovery evidence.
function checkpoint(publication: Publication, update: MappingUpdate, request?: RequestStep) {
  const { db, app, mappingId, claim } = publication;
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const row = yield* ownedMapping(tx, app, mappingId, claim);
      const retained = request
        ? [
            ...(row.retainedRequests ?? []).filter(
              (step) => step.requestId !== request.requestId && step.outcome === "unresolved",
            ),
            request,
          ]
        : row.retainedRequests;
      yield* tx.update(app.synza_stripe_product, mappingId, {
        ...update,
        retainedRequests: retained,
        updatedAt: yield* DateTime.nowAsDate,
      } satisfies Partial<MappingInsert>);
    }),
  );
}

function releaseClaim(publication: Publication) {
  return checkpoint(publication, { publicationClaim: null });
}

const acceptVerifiedMapping = Effect.fnUntraced(function* (
  publication: Publication,
  priceId: string,
) {
  return yield* checkpoint(publication, {
    stripePriceId: priceId,
    mappingVerifiedAt: yield* DateTime.nowAsDate,
    syncedAt: yield* DateTime.nowAsDate,
    publicationClaim: null,
  });
});

const writeStripeCatalog = Effect.fnUntraced(function* <
  Resource extends { id: string; livemode: boolean },
  Params extends NonNullable<RequestStep["parameters"]>,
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
  const step: RequestStep = {
    requestId,
    outcome: "unresolved",
    accountId: destination.accountId,
    livemode: destination.livemode,
    method: "POST",
    route: operation.route,
    apiVersion: stripeApiVersion,
    idempotencyKey: requestId,
    parameters: requestParameters,
    firstAttemptAt: (yield* DateTime.nowAsDate).toISOString(),
    ...(operation.targetResourceId === undefined
      ? {}
      : { targetResourceId: operation.targetResourceId }),
  };
  // @lat: [[stripeExecution#Completion and recovery#Catalog recovery limits]]
  // Ownership is mandatory; request context capture is best-effort.
  yield* Effect.ignore(checkpoint(publication, {}, step));
  yield* billingTransaction(db, (tx) => ownedMapping(tx, app, mappingId, claim));
  // Jazz waits can exhaust the window. The supplied client's internal attempts
  // still need a transport guard; this check cannot constrain its SDK retries.
  if (!isWithinStripeRetryWindow(step.firstAttemptAt, yield* Clock.currentTimeMillis)) {
    return yield* new CatalogPublicationError({
      code: "BLOCKED",
      message:
        "Stripe request is outside its original retry window. Reconcile before publishing again.",
    });
  }
  const resource = yield* Effect.tryPromise({
    try: () =>
      operation.send(requestParameters, { ...stripeRequestOptions, idempotencyKey: requestId }),
    // A final response cannot rule out effects from an earlier SDK attempt.
    catch: (cause) =>
      new CatalogPublicationError({
        code: "BLOCKED",
        message: `Unknown Stripe outcome for request ${requestId}. Reconcile before publishing again.`,
        cause,
      }),
  });
  yield* checkpoint(publication, {}, { ...step, observedResourceId: resource.id });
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
    {
      ...step,
      outcome: "verifiedResult",
      observedResourceId: resource.id,
      outcomeObservedAt: (yield* DateTime.nowAsDate).toISOString(),
    },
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
  const product =
    existing?.name === name
      ? existing
      : yield* writeStripeCatalog(publication, {
          route: productId ? `/v1/products/${productId}` : "/v1/products",
          params: { name },
          send: (params, request) =>
            productId
              ? stripe.products.update(productId, params, request)
              : stripe.products.create(params, request),
          verify: (value) =>
            Effect.succeed(
              value.active && value.name === name && (!productId || value.id === productId),
            ),
          record: (value) => ({ stripeProductId: value.id }),
          targetResourceId: productId,
        });
  yield* checkpoint(publication, {
    stripeProductId: product.id,
    syncedAt: yield* DateTime.nowAsDate,
  });
  return product;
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
