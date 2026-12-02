import { Data, DateTime, Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { Jazz } from "jazz-tools/backend";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import { JazzBackend } from "jazz-tools/effect/backend";
import type Stripe from "stripe";

import { acceptReadyVersions, type CatalogTables, type RetainedPlanVersion } from "synza/catalog";
import { billingTransaction } from "synza/jazz";

import { stripeDestination, type StripeDestination } from "#internal/stripeDestination.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import type { SynzaStripeProduct } from "#jazz/managed-app/jazz.generated.ts";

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

export type MappingInsert = Pick<Mapping, "planId" | "planVersionId"> &
  Partial<Omit<Mapping, "id" | "planId" | "planVersionId">> & {
    recordedAt: Date;
    updatedAt: Date;
    syncedAt?: Date | null;
  };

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
      const now = yield* DateTime.nowAsDate;
      const fields = {
        publicationClaim: claim,
        publicationScope: scope,
        ...(productId ? { stripeProductId: productId } : {}),
        updatedAt: now,
      } satisfies Partial<MappingInsert>;
      if (current) yield* tx.update(mappings, current.id, fields);
      const row =
        current ??
        (yield* tx.insert(mappings, {
          planId: version.planId,
          planVersionId: version.id,
          recordedAt: now,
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
