import { Data, Effect, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { Jazz } from "jazz-tools/backend";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import { JazzBackend } from "jazz-tools/effect/backend";
import type Stripe from "stripe";
import {
  acceptReadyVersions,
  catalogTransaction,
  type CatalogTables,
  type RetainedPlanVersion,
} from "synza/effect";
import { RetainedRequestsSchema, type RequestStep } from "../jazz/stripe.payloads.ts";
import { catalogRequestOptions } from "../internal/stripeRequest.ts";

type Mapping = {
  id: string;
  planId: string;
  planVersionId: string;
  stripeProductId: string | null;
  stripePriceId: string | null;
  mappingVerifiedAt: Date | null;
  publicationClaim: string | null;
  publicationScope: string | null;
  retainedRequests: readonly RequestStep[] | null;
};

export type MappingInsert = Pick<Mapping, "planId" | "planVersionId"> &
  Partial<Omit<Mapping, "id" | "planId" | "planVersionId">> & {
    recordedAt: Date;
    updatedAt: Date;
    syncedAt?: Date | null;
  };

// Generated Jazz handles represent open JSON values as unknown. Narrow reads with
// the payload schema; MappingInsert checks local writes at compile time.
type StoredMapping = Omit<Mapping, "retainedRequests"> & {
  retainedRequests: readonly unknown[] | null;
};
type StoredMappingInsert = Omit<MappingInsert, "retainedRequests"> & {
  retainedRequests?: readonly unknown[] | null;
};

export type PublicationTables = CatalogTables & {
  synza_stripe_product: TableProxy<StoredMapping, StoredMappingInsert> &
    QueryBuilder<StoredMapping> & {
      where(
        filter: { planId: string } | { id: string } | { planVersionId: string },
      ): QueryBuilder<StoredMapping>;
    };
};

export class CatalogPublicationError extends Data.TaggedError("CatalogPublicationError")<{
  readonly code:
    | "BLOCKED"
    | "CONFLICT"
    | "STRIPE_READ"
    | "INVALID_EVIDENCE"
    | "SETUP";
  readonly message: string;
  readonly cause?: unknown;
}> {}

export function decodeRetainedRequests(
  requests: readonly unknown[] | null,
): Effect.Effect<readonly RequestStep[] | null, CatalogPublicationError> {
  if (requests === null) return Effect.succeed(null);
  return Schema.decodeUnknownEffect(RetainedRequestsSchema)(requests).pipe(
    Effect.mapError(
      (cause) =>
        new CatalogPublicationError({
          code: "INVALID_EVIDENCE",
          message: "Retained Stripe request evidence is invalid.",
          cause,
        }),
    ),
  );
}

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

export type Destination = { accountId: string; livemode: boolean; scope: string };

export const stripeDestination = Effect.fnUntraced(function* (stripe: Stripe) {
  const account = yield* stripeRead("Could not establish the Stripe account.", () =>
    stripe.accounts.retrieve(null, {}, catalogRequestOptions),
  );
  const balance = yield* stripeRead("Could not establish the Stripe mode.", () =>
    stripe.balance.retrieve({}, catalogRequestOptions),
  );
  if (!account.id || typeof balance.livemode !== "boolean") {
    return yield* new CatalogPublicationError({
      code: "INVALID_EVIDENCE",
      message: "Stripe destination is unknown.",
    });
  }
  return {
    accountId: account.id,
    livemode: balance.livemode,
    scope: `${account.id}:${balance.livemode}`,
  };
});

// @lat: [[stripeExecution#Publication coordination]]
// The Plan-wide claim does not expire. A missing response is not permission to send another write.
export function claimPublication(
  db: JazzDb,
  tables: PublicationTables,
  version: RetainedPlanVersion,
  scope: string,
  claim: string,
) {
  return catalogTransaction(db, (tx) =>
    Effect.gen(function* () {
      const mappings = tables.synza_stripe_product;
      const rows = yield* tx.all(mappings);
      const planRows = rows.filter((row) => row.planId === version.planId);
      if (rows.some((row) => row.publicationScope !== null && row.publicationScope !== scope)) {
        return yield* new CatalogPublicationError({
          code: "CONFLICT",
          message: "The billing store is bound to another Stripe destination.",
        });
      }
      if (planRows.some((row) => row.publicationClaim !== null)) {
        return yield* new CatalogPublicationError({
          code: "BLOCKED",
          message: `Publication for "${version.planId}" is active or needs reconciliation.`,
        });
      }
      const exactRows = planRows.filter((row) => row.planVersionId === version.id);
      if (exactRows.length > 1) {
        return yield* new CatalogPublicationError({
          code: "CONFLICT",
          message: "The Plan version has duplicate Stripe mappings.",
        });
      }
      const current = exactRows[0];
      const knownProducts = new Set(
        planRows.flatMap((row) => (row.stripeProductId === null ? [] : [row.stripeProductId])),
      );
      if (knownProducts.size > 1) {
        return yield* new CatalogPublicationError({
          code: "CONFLICT",
          message: "The Plan has conflicting Stripe Product mappings.",
        });
      }
      const now = new Date();
      const fields = {
        publicationClaim: claim,
        publicationScope: scope,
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
        productId: knownProducts.values().next().value,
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
      (row): row is StoredMapping => row?.publicationClaim === claim,
      () =>
        new CatalogPublicationError({
          code: "BLOCKED",
          message: "Publication no longer owns its claim.",
        }),
    ),
    Effect.flatMap((row) =>
      decodeRetainedRequests(row.retainedRequests).pipe(
        Effect.map((retainedRequests) => ({ ...row, retainedRequests })),
      ),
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
