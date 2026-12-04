import { randomUUID } from "node:crypto";

import { Clock, Data, DateTime, Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { Jazz } from "jazz-tools/backend";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import { JazzBackend } from "jazz-tools/effect/backend";
import type Stripe from "stripe";

import {
  acceptReadyVersions,
  evaluateCatalog,
  retainCatalogVersions,
  validateCatalog,
  validateRetainedFeatures,
  type CatalogTables,
  type PlanDeclaration,
  type RetainedPlanVersion,
} from "synza/catalog";
import { billingTransaction } from "synza/jazz";
import type { CatalogPublicationPreview } from "synza/plugin";

import type {
  SynzaStripeProduct,
  SynzaStripeProductInsert,
} from "#jazz/managed-app/jazz.generated.ts";
import { stripeRequestOptions, isWithinStripeRetryWindow } from "#provider/requestPolicy.ts";
import { completeListEffect } from "#provider/resources.ts";
import { stripeDestination, type StripeDestination } from "#provider/scope.ts";

import { matchesStripePrice, resolveStripeTaxTreatment, type PriceTerms } from "./terms.ts";

export type CatalogInputs = {
  readonly jazz: Jazz;
  readonly app: PublicationTables;
  readonly stripe: Stripe;
  readonly plans: readonly PlanDeclaration[];
  readonly currency?: "usd" | "eur" | undefined;
  readonly taxTreatment?: "inclusive" | "exclusive" | undefined;
};

export const prepareCatalog = Effect.fnUntraced(function* (options: CatalogInputs) {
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
  return { db, plans, currency, destination, taxTreatment };
});

// @lat: [[stripe#Catalog publication]]
// Preview reads retained proof only. It neither scans remote drift nor accepts readiness.
export const previewCatalog = Effect.fnUntraced(function* (options: CatalogInputs) {
  const { db, plans, currency, destination, taxTreatment } = yield* prepareCatalog(options);
  const versions = yield* evaluateCatalog(db, options.app, { plans, currency, taxTreatment });
  const mappings = yield* db.all(options.app.synza_stripe_product);
  return {
    currency,
    taxTreatment: taxTreatment ?? null,
    destination: destination
      ? { accountId: destination.accountId, livemode: destination.livemode }
      : null,
    plans: versions.map((version): CatalogPublicationPreview["plans"][number] => {
      const base = { planId: version.planId, version: version.version, change: version.action };
      if (!version.paid) {
        return { ...base, publication: version.publishedAt === null ? "incomplete" : "ready" };
      }
      const exact = mappings.filter((mapping) => mapping.planVersionId === version.versionId);
      const conflict = destination
        ? publicationConflict(mappings, version.planId, version.versionId, destination.scope)
        : undefined;
      if (conflict) return { ...base, publication: "blocked", reason: conflict.message };
      // Readiness counts every exact-version mapping, including malformed cross-Plan rows.
      // Keep claim admission unchanged; this stricter read must not report false readiness.
      if (exact.length > 1) {
        return {
          ...base,
          publication: "blocked",
          reason: "The Plan version has duplicate Stripe mappings.",
        };
      }
      const [mapping] = exact;
      const ready =
        version.publishedAt !== null &&
        mapping !== undefined &&
        mapping.planId === version.planId &&
        mapping.mappingVerifiedAt !== null &&
        !!mapping.stripeProductId &&
        !!mapping.stripePriceId &&
        mapping.publicationScope === destination?.scope;
      return { ...base, publication: ready ? "ready" : "incomplete" };
    }),
  } satisfies CatalogPublicationPreview;
});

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
                pendingPhase: action.phase,
                pendingProductName: action.productName,
              }
            : {}),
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
    readonly phase: PublicationAction["phase"];
    readonly params: Params;
    readonly send: (params: Params, options: Stripe.RequestOptions) => Promise<Resource>;
    readonly verify: (resource: Resource) => Effect.Effect<boolean, VerificationError>;
    readonly record: (resource: Resource) => MappingUpdate;
  },
) {
  const { db, app, destination, planId, mappingId, claim } = publication;
  // Each claim runs Product then Price once; SDK retries reuse that phase's key.
  const requestId = publicationRequestId(claim, operation.phase);
  const firstAttemptAt = yield* DateTime.nowAsDate;
  const requestParameters = {
    ...operation.params,
    metadata: { synza_catalog_request: requestId, synza_plan: planId },
  };
  const step: PublicationAction = {
    requestId,
    phase: operation.phase,
    productName:
      "name" in operation.params && typeof operation.params.name === "string"
        ? operation.params.name
        : null,
  };
  // @lat: [[stripeExecution#Completion and recovery#Catalog recovery limits]]
  // Ownership is mandatory; request context capture is best-effort.
  yield* Effect.ignore(checkpoint(publication, {}, step));
  yield* billingTransaction(db, (tx) => ownedMapping(tx, app, mappingId, claim));
  // Jazz waits can exhaust the window. Supplied-client SDK retries are an
  // accepted limitation: this boundary check cannot constrain those attempts.
  if (!isWithinStripeRetryWindow(firstAttemptAt, yield* Clock.currentTimeMillis)) {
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
  yield* checkpoint(publication, operation.record(resource), null);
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
    });
    return existing;
  }
  return yield* writeStripeCatalog(publication, {
    phase: "product",
    params: { name },
    send: (params, request) =>
      productId
        ? stripe.products.update(productId, params, request)
        : stripe.products.create(params, request),
    verify: (value) =>
      Effect.succeed(value.active && value.name === name && (!productId || value.id === productId)),
    record: (value) => ({ stripeProductId: value.id }),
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
    phase: "price",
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

type Mapping = Pick<
  SynzaStripeProduct,
  | "id"
  | "planId"
  | "planVersionId"
  | "stripeProductId"
  | "stripePriceId"
  | "mappingVerifiedAt"
  | "publicationClaim"
  | "publicationScope"
  | "pendingPhase"
  | "pendingProductName"
>;

export type PublicationAction = {
  readonly requestId: string;
  readonly phase: NonNullable<Mapping["pendingPhase"]>;
  readonly productName: Mapping["pendingProductName"];
};

export const clearPublicationAction = {
  pendingPhase: null,
  pendingProductName: null,
} as const;

export function publicationRequestId(claim: string, phase: PublicationAction["phase"]): string {
  return `${claim}:${phase}`;
}

export function readPublicationAction(row: Mapping): PublicationAction | undefined {
  if (row.pendingPhase === null) {
    if (row.pendingProductName !== null)
      throw new Error("An empty publication action has partial inputs.");
    return;
  }
  if (
    !row.publicationClaim ||
    (row.pendingPhase !== "product" && row.pendingPhase !== "price") ||
    (row.pendingPhase === "product" && row.pendingProductName === null) ||
    (row.pendingPhase === "price" && row.pendingProductName !== null)
  )
    throw new Error("Publication action inputs are incomplete.");
  return {
    requestId: publicationRequestId(row.publicationClaim, row.pendingPhase),
    phase: row.pendingPhase,
    productName: row.pendingProductName,
  };
}

export type MappingInsert = SynzaStripeProductInsert;

export type PublicationTables = CatalogTables & {
  synza_stripe_product: TableProxy<Mapping, MappingInsert> &
    QueryBuilder<Mapping> & {
      where(
        filter: { planId: string } | { id: string } | { planVersionId: string },
      ): QueryBuilder<Mapping>;
    };
};

export class CatalogPublicationError extends Data.TaggedError("CatalogPublicationError")<{
  readonly code: "BLOCKED" | "CONFLICT" | "STRIPE_READ" | "INVALID_EVIDENCE" | "SETUP";
  readonly message: string;
  readonly cause?: unknown;
}> {}

export function stripeRead<A>(message: string, call: () => Promise<A>) {
  return Effect.tryPromise({
    try: call,
    catch: (cause) => new CatalogPublicationError({ code: "STRIPE_READ", message, cause }),
  });
}

export const publicationDatabase = Effect.fnUntraced(function* (jazz: Jazz) {
  yield* Effect.tryPromise({
    try: () => jazz.ready(),
    catch: (cause) =>
      new CatalogPublicationError({ code: "SETUP", message: "Jazz is not ready.", cause }),
  });
  return yield* JazzBackend.fromJazz(jazz).authority;
});

export type Destination = StripeDestination;

export const catalogDestination = Effect.fnUntraced(function* (stripe: Stripe) {
  return yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(
      (error) =>
        new CatalogPublicationError({
          code: error.code,
          message: error.message,
          ...(error.code === "STRIPE_READ" ? { cause: error.cause } : {}),
        }),
    ),
  );
});

// Shared admission rules. Preview can call these without claiming or accepting state.
export function publicationConflict(
  rows: readonly Mapping[],
  planId: string,
  versionId: string | null,
  scope: string,
): CatalogPublicationError | undefined {
  const planRows = rows.filter((row) => row.planId === planId);
  if (rows.some((row) => row.publicationScope !== null && row.publicationScope !== scope)) {
    return new CatalogPublicationError({
      code: "CONFLICT",
      message: "The billing store is bound to another Stripe destination.",
    });
  }
  if (planRows.some((row) => row.publicationClaim !== null)) {
    return new CatalogPublicationError({
      code: "BLOCKED",
      message: `Publication for "${planId}" is active or needs reconciliation.`,
    });
  }
  if (planRows.filter((row) => row.planVersionId === versionId).length > 1) {
    return new CatalogPublicationError({
      code: "CONFLICT",
      message: "The Plan version has duplicate Stripe mappings.",
    });
  }
  const knownProducts = new Set(
    planRows.flatMap((row) => (row.stripeProductId === null ? [] : [row.stripeProductId])),
  );
  if (knownProducts.size > 1) {
    return new CatalogPublicationError({
      code: "CONFLICT",
      message: "The Plan has conflicting Stripe Product mappings.",
    });
  }
}

// @lat: [[stripeExecution#Publication coordination]]
// The Plan-wide claim does not expire. A missing response is not permission to send another write.
export function claimPublication(
  db: JazzDb,
  tables: PublicationTables,
  version: RetainedPlanVersion,
  scope: string,
  claim: string,
) {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const mappings = tables.synza_stripe_product;
      const rows = yield* tx.all(mappings);
      const conflict = publicationConflict(rows, version.planId, version.id, scope);
      if (conflict) return yield* conflict;
      const planRows = rows.filter((row) => row.planId === version.planId);
      const current = planRows.find((row) => row.planVersionId === version.id);
      const productId = planRows.find((row) => row.stripeProductId !== null)?.stripeProductId;
      const fields = {
        publicationClaim: claim,
        publicationScope: scope,
        ...(productId ? { stripeProductId: productId } : {}),
      } satisfies Partial<MappingInsert>;
      if (current) yield* tx.update(mappings, current.id, fields);
      const row =
        current ??
        (yield* tx.insert(mappings, {
          planId: version.planId,
          planVersionId: version.id,
          ...fields,
        } satisfies MappingInsert));
      return {
        mappingId: row.id,
        productId: productId ?? undefined,
        priceId: row.stripePriceId,
        verified: row.mappingVerifiedAt !== null,
      };
    }),
  );
}

export function ownedMapping(
  tx: JazzTransaction,
  tables: PublicationTables,
  id: string,
  claim: string,
) {
  return tx.all(tables.synza_stripe_product.where({ id })).pipe(
    Effect.map((rows) => rows[0]),
    Effect.filterOrFail(
      (row): row is Mapping => row?.publicationClaim === claim,
      () =>
        new CatalogPublicationError({
          code: "BLOCKED",
          message: "Publication no longer owns its claim.",
        }),
    ),
    Effect.flatMap((row) =>
      Effect.try({
        try: () => ({ ...row, action: readPublicationAction(row) }),
        catch: (cause) =>
          new CatalogPublicationError({
            code: "INVALID_EVIDENCE",
            message: "Publication action evidence is invalid.",
            cause,
          }),
      }),
    ),
  );
}

export function acceptStripeReadyVersions(
  db: JazzDb,
  tables: PublicationTables,
  versions: readonly RetainedPlanVersion[],
  scope: string | undefined,
) {
  return acceptReadyVersions(db, tables, versions, (tx, version) =>
    Effect.gen(function* () {
      // @lat: [[stripe#Catalog publication]]
      // Read proof in this transaction so concurrent mapping changes cannot bypass readiness checks.
      const mappings = yield* tx.all(
        tables.synza_stripe_product.where({ planVersionId: version.id }),
      );
      const [mapping] = mappings;
      if (
        mappings.length !== 1 ||
        !mapping?.mappingVerifiedAt ||
        !mapping.stripeProductId ||
        !mapping.stripePriceId ||
        mapping.publicationScope !== scope
      ) {
        return yield* new CatalogPublicationError({
          code: "INVALID_EVIDENCE",
          message: "Paid readiness requires a verified Stripe mapping.",
        });
      }
    }),
  ).pipe(
    Effect.catchTag("CatalogReadinessError", (error) =>
      Effect.fail(new CatalogPublicationError({ code: error.code, message: error.message })),
    ),
  );
}
