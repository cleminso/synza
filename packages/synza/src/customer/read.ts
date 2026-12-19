/* Read Customer profiles with their current subscriptions and entitlements. */
import { DateTime, Effect, Option, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { entitlementSummaries } from "#entitlement/allocations.ts";
import type { EntitlementSummary } from "#entitlement/allocations.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { app, SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import { subscriptionSummaries } from "#subscription/summary.ts";
import type { Observations, SubscriptionSummary } from "#subscription/summary.ts";

import { customerInput, decodeCustomerId, metadata } from "./input.ts";

// @lat: [[customer#Get a Customer]]
export const getCustomer = Effect.fnUntraced(function* <E = never>(
  db: JazzDb,
  tables: ReadTables,
  input: unknown,
  observations?: Observations<E>,
  expectedId?: string,
) {
  const { id } = yield* decodeCustomerId(input);
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* tx.one(tables.synza_customer.where({ customerId: id }));
      if (Option.isNone(customer) || (expectedId !== undefined && customer.value.id !== expectedId))
        return null;
      const now = yield* DateTime.nowAsDate;
      return yield* summary(tx, tables, customer.value, now, observations);
    }),
  );
});

// @lat: [[customer#List Customers]]
export const listCustomers = Effect.fnUntraced(function* <E = never>(
  db: JazzDb,
  tables: ReadTables,
  input: unknown = {},
  observations?: Observations<E>,
) {
  const { limit = 50, offset = 0, planIds } = yield* decodeList(input);
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      let query = tables.synza_customer.orderBy("customerId");
      if (planIds?.length) {
        const versions = yield* tx.all(
          tables.synza_plan_version.where({ planId: { in: [...planIds] } }),
        );
        const current = yield* tx.all(
          tables.synza_subscription.where({
            planVersionId: { in: versions.map((row) => row.id) },
            phase: "accepted",
            endedAt: null,
          }),
        );
        query = query.where({ id: { in: current.map((row) => row.customerId) } });
      }
      const rows = yield* tx.all(query);
      const now = yield* DateTime.nowAsDate;
      const data = yield* Effect.forEach(rows.slice(offset, offset + limit), (row) =>
        summary(tx, tables, row, now, observations),
      );
      return {
        data,
        total: rows.length,
        hasMore: offset + data.length < rows.length,
        limit,
        offset,
      };
    }),
  );
});

// @lat: [[customer#Customer summaries]]
const summary = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: ReadTables,
  customer: SynzaCustomer,
  now: Date,
  observations?: Observations<E>,
) {
  const entries = yield* decodeMetadata(customer.metadata);
  const rows = yield* tx.all(
    tables.synza_subscription.where({ customerId: customer.id }).include({ planVersion: true }),
  );
  const subscriptions = yield* subscriptionSummaries(tx, rows, observations);
  const entitlements = yield* entitlementSummaries(tx, tables, customer.id, rows, now);
  const result: CustomerSummary = {
    id: customer.customerId,
    ...(customer.name !== null && { name: customer.name }),
    ...(customer.email !== null && { email: customer.email }),
    ...(entries !== null && { metadata: entries }),
    subscriptions,
    entitlements,
  };
  return result;
});

const decodeList = customerInput(
  Schema.Struct({
    limit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    offset: Schema.optional(Schema.Natural),
    planIds: Schema.optional(Schema.Array(Schema.String)),
  }),
);
const decodeMetadata = Schema.decodeUnknownEffect(Schema.NullOr(metadata));

export interface CustomerSummary {
  readonly id: string;
  readonly name?: string | undefined;
  readonly email?: string | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly subscriptions: readonly SubscriptionSummary[];
  readonly entitlements: readonly EntitlementSummary[];
}

type ReadTables = Pick<
  typeof app,
  | "synza_customer"
  | "synza_subscription"
  | "synza_plan_version"
  | "synza_plan_feature"
  | "synza_entitlement"
>;
