import { Effect, Option } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { CustomerError, customerStorageError, type CustomerTables } from "synza/customer";
import { billingTransaction } from "synza/jazz";

import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeDestination } from "#internal/stripeDestination.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import type { PurchaseTables } from "#subscription/purchase.storage.ts";

import { readCustomerAction, type CustomerActionColumns } from "./customerAction.model.ts";

type Row = { id: string };
type CustomerScoped<RowType extends Row, Init = unknown> = TableProxy<RowType, Init> & {
  where(filter: { customerId: string }): QueryBuilder<RowType>;
};
type Association = Row &
  CustomerActionColumns & {
    customerId: string;
    stripeCustomerId: string | null;
    syncedEmail: string | null;
    syncedName: string | null;
    syncedMetadata: unknown;
    profileSyncedAt: Date | null;
  };
type StoredAssociationInsert = Partial<CustomerActionColumns> & {
  customerId: string;
  recordedAt: Date;
  updatedAt: Date;
  stripeCustomerId?: string | null;
  syncedEmail?: string | null;
  syncedName?: string | null;
  syncedMetadata?: unknown;
  profileSyncedAt?: Date | null;
};
export type AssociationInsert = Omit<StoredAssociationInsert, "syncedMetadata"> & {
  syncedMetadata?: Readonly<Record<string, string>> | null;
};
export type StripeCustomerTables = CustomerTables &
  Pick<PurchaseTables, "synza_subscriptions" | "synza_stripe_product"> & {
    synza_stripe_customer: TableProxy<Association, StoredAssociationInsert> & {
      where(
        filter: { customerId: string } | { stripeCustomerId: string },
      ): QueryBuilder<Association>;
    };
    synza_stripe_subscription: PurchaseTables["synza_stripe_subscription"];
    synza_stripe_invoice: CustomerScoped<Row & { invoiceId: string }>;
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
    action: yield* Effect.try({
      try: () => readCustomerAction(row),
      catch: () => unknownOutcome("Stripe Customer action evidence is invalid."),
    }),
  };
});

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

export const connectStripeCustomer = Effect.fnUntraced(function* (
  options: Pick<StripeCustomerOptions, "apiKey" | "stripeConfig">,
) {
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const { accountId, livemode } = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(loadError),
  );
  return { stripe, accountId, livemode };
});
export type CustomerConnection = Effect.Success<ReturnType<typeof connectStripeCustomer>>;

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
