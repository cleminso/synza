import { Effect, Option, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { CustomerError, customerStorageError, type CustomerTables } from "synza/customer";
import { billingTransaction } from "synza/jazz";

import type {
  SynzaStripeCustomer,
  SynzaStripeCustomerInsert,
} from "#jazz/managed-app/jazz.generated.ts";
import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { stripeDestination } from "#provider/scope.ts";
import type { PurchaseTables } from "#subscriptions/purchase.ts";

type Row = { id: string };
type CustomerScoped<RowType extends Row, Init = unknown> = TableProxy<RowType, Init> & {
  where(filter: { customerId: string }): QueryBuilder<RowType>;
};
type CustomerCreationFields = "pendingRequestId" | "pendingSenderStopped";
type Association = Pick<
  SynzaStripeCustomer,
  | CustomerCreationFields
  | "id"
  | "customerId"
  | "stripeCustomerId"
  | "ownedMetadataKeys"
  | "accountId"
  | "livemode"
>;
export type AssociationInsert = Pick<
  SynzaStripeCustomerInsert,
  | CustomerCreationFields
  | "customerId"
  | "stripeCustomerId"
  | "ownedMetadataKeys"
  | "accountId"
  | "livemode"
>;

export const clearCustomerCreation = {
  pendingRequestId: null,
  pendingSenderStopped: null,
} as const satisfies Partial<AssociationInsert>;

const requestIdSchema = Schema.String.check(Schema.isUUID());
export function readCustomerCreation(
  row: Pick<Association, CustomerCreationFields | "stripeCustomerId" | "accountId" | "livemode">,
) {
  if (row.pendingRequestId === null) {
    if (row.pendingSenderStopped !== null)
      throw new Error("An empty Customer creation has partial identity.");
    return;
  }
  if (
    !row.accountId ||
    typeof row.livemode !== "boolean" ||
    typeof row.pendingSenderStopped !== "boolean"
  )
    throw new Error("Customer creation identity is incomplete.");
  return {
    requestId: Schema.decodeUnknownSync(requestIdSchema)(row.pendingRequestId),
    accountId: row.accountId,
    livemode: row.livemode,
    senderStopped: row.pendingSenderStopped,
    targetId: row.stripeCustomerId,
  };
}
export type CustomerCreation = NonNullable<ReturnType<typeof readCustomerCreation>>;
export type StripeCustomerTables = CustomerTables &
  PurchaseTables & {
    synza_stripe_customer: TableProxy<Association, AssociationInsert> & {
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
  readonly tables: Pick<StripeCustomerTables, "synza_customers" | "synza_stripe_customer">;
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

export const readCustomerAssociation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  customerId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_customer.where({ customerId }));
  if (rows.length > 1) return yield* unknownOutcome("Customer has multiple Stripe associations.");
  return rows[0];
});

export const readAssociation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  customerId: string,
) {
  const row = yield* readCustomerAssociation(tx, tables, customerId);
  if (row === undefined) return undefined;
  return {
    ...row,
    creation: yield* Effect.try({
      try: () => readCustomerCreation(row),
      catch: () => unknownOutcome("Stripe Customer creation evidence is invalid."),
    }),
  };
});

export const requireCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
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
