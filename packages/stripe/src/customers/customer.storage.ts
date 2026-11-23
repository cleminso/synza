import { Effect, Option, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";
import {
  billingTransaction,
  CustomerError,
  customerStorageError,
  type CustomerTables,
} from "synza/effect";
import {
  RetainedRequestsReadSchema,
  RemovalCleanupSchema,
  type RequestStep,
  type RemovalCleanup,
} from "../jazz/stripe.payloads.ts";
import { stripeDestination } from "../internal/stripeDestination.ts";
import { customerRequestOptions, customerStripeClient } from "./customerStripeClient.ts";

type Row = { id: string };
type CustomerScoped<RowType extends Row, Init = unknown> = TableProxy<RowType, Init> & {
  where(filter: { customerId: string }): QueryBuilder<RowType>;
};
type Association = Row & {
  customerId: string;
  stripeCustomerId: string | null;
  syncedEmail: string | null;
  syncedName: string | null;
  syncedMetadata: unknown;
  profileSyncedAt: Date | null;
  retainedRequests: unknown;
  removalCleanup: unknown;
};
type StoredAssociationInsert = {
  customerId: string;
  recordedAt: Date;
  updatedAt: Date;
  stripeCustomerId?: string | null;
  syncedEmail?: string | null;
  syncedName?: string | null;
  syncedMetadata?: unknown;
  profileSyncedAt?: Date | null;
  retainedRequests?: unknown;
  removalCleanup?: unknown;
};
export type AssociationInsert = Omit<
  StoredAssociationInsert,
  "syncedMetadata" | "retainedRequests" | "removalCleanup"
> & {
  syncedMetadata?: Readonly<Record<string, string>> | null;
  retainedRequests?: readonly RequestStep[] | null;
  removalCleanup?: RemovalCleanup | null;
};
export type StripeCustomerTables = CustomerTables & {
  synza_stripe_customer: TableProxy<Association, StoredAssociationInsert> & {
    where(filter: { customerId: string } | { stripeCustomerId: string }): QueryBuilder<Association>;
  };
  synza_stripe_subscription: CustomerScoped<
    Row & {
      planVersionId: string;
      outcome: "unresolved" | "scheduled" | "accepted" | "confirmedFailure" | "terminalUnpaid";
      checkoutSessionId: string | null;
      subscriptionScheduleId: string | null;
      subscriptionId: string | null;
      sourceSubscriptionId: string | null;
      retainedRequests: unknown;
    }
  >;
  synza_stripe_invoice: CustomerScoped<Row>;
  synza_stripe_payment_method: CustomerScoped<Row>;
};
export type StripeCustomerOptions = {
  readonly db: JazzDb;
  readonly tables: StripeCustomerTables;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
};

export const unknownOutcome = (message: string) =>
  new CustomerError({ code: "OUTCOME_UNKNOWN", message });
export const loadError = () =>
  new CustomerError({
    code: "SERVICE_UNAVAILABLE",
    message: "Stripe did not provide Customer evidence.",
  });

export function customerTransaction<A>(
  db: JazzDb,
  body: (tx: JazzTransaction) => Effect.Effect<A, CustomerError | JazzError>,
) {
  return billingTransaction(db, body).pipe(
    Effect.mapError((error) =>
      error instanceof CustomerError ? error : customerStorageError(error),
    ),
  );
}

export const readAssociation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerTables,
  customerId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_customer.where({ customerId }));
  if (rows.length > 1) return yield* unknownOutcome("Customer has multiple Stripe associations.");
  const row = rows[0];
  if (row === undefined) return undefined;
  return {
    ...row,
    retainedRequests: yield* decodeRequests(row.retainedRequests),
    removalCleanup:
      row.removalCleanup === null
        ? undefined
        : yield* Schema.decodeUnknownEffect(RemovalCleanupSchema)(row.removalCleanup).pipe(
            Effect.mapError(() => unknownOutcome("Stripe cleanup inventory is invalid.")),
          ),
  };
});

export function decodeRequests(value: unknown) {
  return value === null
    ? Effect.succeed([] as readonly RequestStep[])
    : Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(value).pipe(
        Effect.mapError(() => unknownOutcome("Stripe request evidence is invalid.")),
      );
}

export const requireCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerTables,
  customerId: string,
  removalId: string | null,
) {
  const customer = yield* tx.one(tables.synza_customers.where({ id: customerId }));
  if (Option.isNone(customer) || customer.value.removalId !== removalId) {
    return yield* new CustomerError({
      code: "CONFLICT",
      message: "Customer lifecycle state changed.",
    });
  }
  return customer.value;
});

export const connectStripeCustomer = Effect.fnUntraced(function* (options: StripeCustomerOptions) {
  const stripe = yield* customerStripeClient(options.apiKey, options.stripeConfig);
  const { accountId, livemode } = yield* stripeDestination(stripe, customerRequestOptions).pipe(
    Effect.mapError(loadError),
  );
  return { stripe, accountId, livemode };
});
export type CustomerConnection = Effect.Success<ReturnType<typeof connectStripeCustomer>>;

export function sameDestination(request: RequestStep, connection: CustomerConnection) {
  return request.accountId === connection.accountId && request.livemode === connection.livemode;
}

// A missing cursor or pagination flag cannot establish complete discovery.
export async function* customerPages<A extends { id: string }>(
  load: (startingAfter: string | undefined) => Promise<Stripe.ApiList<A>>,
) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  while (true) {
    const page = await load(cursor);
    if (page.object !== "list" || !Array.isArray(page.data) || typeof page.has_more !== "boolean") {
      throw loadError();
    }
    for (const row of page.data) {
      if (typeof row?.id !== "string" || !row.id || seen.has(row.id)) throw loadError();
      seen.add(row.id);
      cursor = row.id;
      yield row;
    }
    if (!page.has_more) return;
    if (page.data.length === 0) throw loadError();
  }
}
