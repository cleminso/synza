/* Read Customer profiles, Subscription summaries and effective entitlements. */
import { Data, DateTime, Effect, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { defineOperation } from "#api/operation.ts";
import { paginationFields } from "#api/pagination.ts";
import { entitlementSummaries } from "#entitlement/allocations.ts";
import type { EntitlementSummary } from "#entitlement/allocations.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { app, SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";
import { currentSelections, openSubscriptions } from "#subscription/terms.ts";

import { customerInput, decodeCustomerId, metadata } from "./input.ts";
import { subscriptionSummaries } from "./subscriptions.ts";
import type { SubscriptionSummary, Observations } from "./subscriptions.ts";

type CustomerReads = Pick<BillingContext, "db" | "tables"> & {
  readonly provider: { readonly subscription: { readonly observations: Observations } };
};

// @lat: [[customer#Get a Customer]]
export const getCustomer = defineOperation(decodeCustomerId)((
  { db, tables, provider }: CustomerReads,
  { id },
) => {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* readCustomerProfile(tx, tables, id);
      if (Option.isNone(customer)) return null;
      const [result] = yield* summaries(
        tx,
        tables,
        [customer.value],
        provider.subscription.observations,
      );
      return result;
    }),
  );
});

const List = Schema.Struct({
  ...paginationFields,
  planIds: Schema.optional(Schema.Array(Schema.String)),
});
type CustomerQuery = typeof List.Encoded;
const decodeList = customerInput(List);

// @lat: [[customer#List Customers]]
export const listCustomers = defineOperation((input: CustomerQuery = {}) => decodeList(input))((
  { db, tables, provider }: CustomerReads,
  { limit, offset, planIds },
) => {
  return billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      let query = tables.synza_customer.orderBy("customerId");
      if (planIds?.length) {
        const data: CustomerSummary[] = [];
        const empty = { data, total: 0, hasMore: false, limit, offset };
        const versions = yield* tx.all(
          tables.synza_plan_version.where({ planId: { in: [...planIds] } }).select("id"),
        );
        if (!versions.length) return empty;
        const current = yield* tx.all(
          tables.synza_subscription
            .where({
              planVersionId: { in: versions.map((row) => row.id) },
              phase: "accepted",
              endedAt: null,
            })
            .select("synzaCustomerId"),
        );
        if (!current.length) return empty;
        query = query.where({ id: { in: current.map((row) => row.synzaCustomerId) } });
      }
      // Jazz has no aggregate count. Keep full profiles limited to the requested page.
      const { length: total } = yield* tx.all(query.select("id"));
      let data: CustomerSummary[];
      if (offset >= total) {
        data = [];
      } else {
        const page = yield* tx.all(query.limit(Math.min(limit, total - offset)).offset(offset));
        data = yield* summaries(tx, tables, page, provider.subscription.observations);
      }
      return { data, total, hasMore: offset + data.length < total, limit, offset };
    }),
  );
});

export function readCustomerProfile(
  tx: JazzTransaction,
  tables: Pick<ReadTables, "synza_customer">,
  customerId: string,
) {
  return tx.one(tables.synza_customer.where({ customerId }));
}

type SubscriptionTables = Pick<
  ReadTables,
  "synza_customer" | "synza_subscription" | "synza_plan_version"
>;

// Selection needs the profile for provider routing, not the public billing summary.
export function readCustomerWithSubscriptions(
  tx: JazzTransaction,
  tables: SubscriptionTables,
  customerId: string,
) {
  return tx.one(
    tables.synza_customer
      .where({ customerId })
      .include({ subscriptions: openSubscriptions(tables) }),
  );
}

export function readSubscriptionOwner(
  tx: JazzTransaction,
  tables: SubscriptionTables,
  where: { customerId: string } | { id: string },
  subscriptions = openSubscriptions(tables),
) {
  return tx.one(
    tables.synza_customer.where(where).select("id", "customerId").include({ subscriptions }),
  );
}

export const requireSynzaCustomerId = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<ReadTables, "synza_customer">,
  customerId: string,
) {
  const owner = yield* tx.one(tables.synza_customer.where({ customerId }).select("id"));
  if (Option.isNone(owner)) return yield* new MissingCustomer({ customerId });
  return owner.value.id;
});

export class MissingCustomer extends Data.TaggedError("MissingCustomer")<{ customerId: string }> {}

// @lat: [[customer#Customer summaries]]
const summaries = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ReadTables,
  customers: readonly SynzaCustomer[],
  observations: Observations,
) {
  const now = yield* DateTime.nowAsDate;
  const synzaCustomerIds = customers.map((row) => row.id);
  const rows = yield* tx.all(
    currentSelections(tables)
      .where({ synzaCustomerId: { in: synzaCustomerIds } })
      .include({ allocations: true }),
  );
  const subscriptions = yield* subscriptionSummaries(rows, tx, observations);
  const balances = yield* entitlementSummaries(tx, tables, synzaCustomerIds, rows, now);
  const results: CustomerSummary[] = [];
  for (const customer of customers) {
    const profile = yield* publicCustomer(customer);
    results.push({
      ...profile,
      subscriptions: subscriptions.get(customer.id) ?? [],
      entitlements: balances.get(customer.id) ?? [],
    });
  }
  return results;
});

export const publicCustomer = (customer: SynzaCustomer) =>
  Effect.map(decodeMetadata(customer.metadata), (entries): Customer => ({
    id: customer.customerId,
    ...(customer.name !== null && { name: customer.name }),
    ...(customer.email !== null && { email: customer.email }),
    ...(entries !== null && { metadata: entries }),
  }));

const decodeMetadata = Schema.decodeUnknownEffect(Schema.NullOr(metadata));

export interface Customer {
  readonly id: string;
  readonly name?: string | undefined;
  readonly email?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
}

export interface CustomerSummary extends Customer {
  readonly subscriptions: readonly SubscriptionSummary[];
  readonly entitlements: readonly EntitlementSummary[];
}

type ReadTables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_feature"
  | "synza_subscription"
  | "synza_plan_version"
  | "synza_entitlement"
>;
