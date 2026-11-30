import { DateTime, Effect, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type { BillingReads, Page, SubscriptionObservation } from "../billing/billingRead.model.ts";
import type { ResetInterval } from "../catalog/catalog.model.ts";
import { allowanceAt } from "../entitlement/accounting.model.ts";
import {
  accountingError,
  invalidInput,
  mapAllowanceError,
} from "../entitlement/entitlement.model.ts";
import { reconcileEntitlements } from "../entitlement/entitlement.storage.ts";
import type {
  AllowanceTables,
  Assignment,
  Entitlement,
} from "../entitlement/entitlement.tables.ts";
import { billingTransaction } from "../jazz/billingTransaction.ts";
import { nextSequence, nonnegativeCounter } from "../jazz/quantity.ts";
import { assignmentStateAt } from "../subscription/assignment.model.ts";
import type { SubscriptionTables } from "../subscription/assignment.storage.ts";
import {
  CustomerError,
  CustomerIdSchema,
  findCustomer,
  isCustomerMetadata,
  type CustomerProfile,
  type CustomerRow,
  type CustomerTables,
} from "./customer.ts";

export type SubscriptionSummary = SubscriptionObservation & {
  readonly planId: string;
  readonly phase: "assigned" | "scheduled";
  readonly scheduledFor: Date | null;
};
export type EntitlementSummary =
  | { readonly featureId: string; readonly kind: "boolean" }
  | {
      readonly featureId: string;
      readonly kind: "metered";
      readonly limit: bigint;
      readonly resetInterval: ResetInterval;
      readonly resetAt: Date;
      readonly remaining: bigint;
    };
export type CustomerSummary = CustomerProfile & {
  readonly id: string;
  readonly subscriptions: readonly SubscriptionSummary[];
  readonly entitlements: readonly EntitlementSummary[];
};

const GetCustomerInputSchema = Schema.Struct({ id: CustomerIdSchema });
// @lat: [[billingReads#Customer queries]]
// Customer pagination requires integers, unlike the safe-integer financial contract.
const Integer = Schema.Finite.check(Schema.makeFilter(Number.isInteger));
const ListCustomersInputSchema = Schema.Struct({
  limit: Schema.optional(Integer.check(Schema.isGreaterThan(0))),
  offset: Schema.optional(Integer.check(Schema.isGreaterThanOrEqualTo(0))),
  planIds: Schema.optional(Schema.Array(Schema.String)),
});
export type GetCustomerInput = typeof GetCustomerInputSchema.Encoded;
export type ListCustomersInput = typeof ListCustomersInputSchema.Encoded;

type CustomerQueryTables = SubscriptionTables & {
  readonly synza_features: AllowanceTables["synza_features"];
};
export type CustomerSubscriptionTables = Pick<
  SubscriptionTables,
  "synza_products" | "synza_subscriptions"
> & Pick<CustomerTables, "synza_customers">;

const readPlanId = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<CustomerSubscriptionTables, "synza_products">,
  planVersionId: string,
) {
  const plans = yield* tx.all(tables.synza_products.where({ id: planVersionId }));
  if (plans.length !== 1) return yield* Effect.fail(accountingError());
  return plans[0]!.planId;
});

const readAssignments = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<CustomerSubscriptionTables, "synza_subscriptions">,
  customerRowId: string,
  asOf: Date,
) {
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: customerRowId }),
  );
  return yield* Effect.try({
    try: () =>
      assignments
        .map((assignment) => ({
          assignment,
          state: assignmentStateAt(assignment, asOf),
        }))
        .filter((entry) => entry.state !== "ended"),
    catch: mapAllowanceError,
  });
});

const summarizeSubscriptions = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<CustomerSubscriptionTables, "synza_products">,
  reads: Pick<BillingReads, "subscriptions">,
  customerRowId: string,
  assignments: Readonly<Effect.Success<ReturnType<typeof readAssignments>>>,
) {
  const observations = yield* reads.subscriptions(
    tx,
    customerRowId,
    assignments.map(({ assignment }) => assignment),
  );
  const subscriptions: SubscriptionSummary[] = [];
  for (const { assignment, state } of assignments) {
    const planId = yield* readPlanId(tx, tables, assignment.planVersionId);
    const observation = observations.get(assignment.id);
    subscriptions.push({
      planId,
      phase: state === "current" ? "assigned" : "scheduled",
      scheduledFor: state === "current" ? null : assignment.scheduledFor,
      billingStatus: observation?.billingStatus ?? null,
      currentPeriodStart: observation?.currentPeriodStart ?? null,
      currentPeriodEnd: observation?.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: observation?.cancelAtPeriodEnd ?? null,
    });
  }
  return subscriptions;
});

// @lat: [[appEvents#Registration and payload]]
// Callback enrichment shares the Customer projection without allowance maintenance.
// No retry is needed: a failed read only skips this best-effort notification.
export const readCustomerSubscriptions = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CustomerSubscriptionTables,
  reads: Pick<BillingReads, "subscriptions">,
  customerId: string,
) {
  return yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      const customer = yield* findCustomer(tx, tables.synza_customers, customerId);
      if (customer === undefined) return undefined;
      const assignments = yield* readAssignments(
        tx,
        tables,
        customer.id,
        yield* DateTime.nowAsDate,
      );
      return yield* summarizeSubscriptions(tx, tables, reads, customer.id, assignments);
    }),
  );
});

const summarizeCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CustomerQueryTables,
  reads: Pick<BillingReads, "subscriptions">,
  customer: CustomerRow,
  assignments: readonly {
    readonly assignment: Assignment & { readonly scheduledFor: Date | null };
    readonly state: "current" | "future" | "ended";
  }[],
  asOf: Date,
) {
  const profile = yield* Effect.try({
    try: () => {
      if (customer.metadata !== null && !isCustomerMetadata(customer.metadata))
        throw accountingError();
      return {
        ...(customer.name === null ? {} : { name: customer.name }),
        ...(customer.email === null ? {} : { email: customer.email }),
        ...(customer.metadata === null ? {} : { metadata: customer.metadata }),
      };
    },
    catch: mapAllowanceError,
  });
  const subscriptions = yield* summarizeSubscriptions(tx, tables, reads, customer.id, assignments);
  const entitlements: EntitlementSummary[] = [];
  if (customer.removalId === null) {
    const roots: Entitlement[] = [];
    // Reconcile current and accepted future assignments together, preserving Continue
    // dependencies. Unactivated scheduled targets have no allocations to earn.
    for (const { assignment } of assignments) {
      if (assignment.phase === "scheduled") continue;
      roots.push(
        ...(yield* tx.all(tables.synza_entitlements.where({ subscriptionId: assignment.id }))),
      );
    }
    const sequence = yield* Effect.try({
      try: () => nonnegativeCounter(customer.billingSequence) + 1n,
      catch: mapAllowanceError,
    });
    const reconciled = yield* reconcileEntitlements(tx, tables, {
      entitlements: roots,
      asOf,
      sequence,
    });
    for (const row of reconciled.entitlements) {
      const assignment = reconciled.assignmentRows.get(row.subscriptionId)!;
      const terms = reconciled.termRows.get(row.productFeatureId)!;
      const allocation = yield* Effect.try({
        try: () => allowanceAt(row, assignment, terms, asOf),
        catch: mapAllowanceError,
      });
      if (allocation === undefined) continue;
      const features = yield* tx.all(tables.synza_features.where({ id: row.featureId }));
      if (features.length !== 1) return yield* Effect.fail(accountingError());
      const featureId = features[0]!.featureId;
      if (allocation.kind === "boolean") entitlements.push({ featureId, kind: "boolean" });
      else {
        if (row.limit === null || terms.resetInterval === null)
          return yield* Effect.fail(accountingError());
        entitlements.push({
          featureId,
          kind: "metered",
          limit: row.limit,
          resetInterval: terms.resetInterval,
          resetAt: allocation.resetAt,
          remaining: allocation.remaining,
        });
      }
    }
    if (reconciled.changed) {
      yield* Effect.try({
        try: () => nextSequence(customer.billingSequence),
        catch: mapAllowanceError,
      });
      yield* tx.update(tables.synza_customers, customer.id, {
        billingSequence: sequence,
        updatedAt: asOf,
      });
    }
  }
  return {
    ...profile,
    id: customer.customerId,
    subscriptions,
    entitlements,
  } satisfies CustomerSummary;
});

// @lat: [[billingReads#Customer summaries]]
// One accepted snapshot includes local observations and lazy allowance maintenance.
export const getCustomer = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CustomerQueryTables,
  reads: Pick<BillingReads, "subscriptions">,
  suppliedInput: GetCustomerInput,
) {
  const input = yield* Schema.decodeEffect(GetCustomerInputSchema)(suppliedInput).pipe(
    Effect.mapError(() => invalidInput("Invalid Customer query input.")),
  );
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* findCustomer(tx, tables.synza_customers, input.id);
      if (customer === undefined) return null;
      const asOf = yield* DateTime.nowAsDate;
      const assignments = yield* readAssignments(tx, tables, customer.id, asOf);
      return yield* summarizeCustomer(tx, tables, reads, customer, assignments, asOf);
    }),
  );
}, Effect.mapError(mapAllowanceError));

// @lat: [[billingReads#Customer queries]]
export const listCustomers = Effect.fnUntraced(function* (
  db: JazzDb,
  tables: CustomerQueryTables,
  reads: Pick<BillingReads, "subscriptions">,
  suppliedInput?: ListCustomersInput,
) {
  const input = yield* Schema.decodeEffect(ListCustomersInputSchema)(
    suppliedInput === undefined ? {} : suppliedInput,
  ).pipe(Effect.mapError(() => invalidInput("Invalid Customer pagination input.")));
  const limit = input.limit ?? 50;
  const offset = input.offset ?? 0;
  return yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const asOf = yield* DateTime.nowAsDate;
      const customers = [...(yield* tx.all(tables.synza_customers))].sort((left, right) =>
        left.customerId < right.customerId ? -1 : left.customerId > right.customerId ? 1 : 0,
      );
      // @lat: [[storage#Customer identifiers]]
      // Duplicate public IDs invalidate the count and identity, even outside the page.
      for (let index = 1; index < customers.length; index++) {
        if (customers[index - 1]!.customerId === customers[index]!.customerId) {
          return yield* new CustomerError({
            code: "INTERNAL_ERROR",
            message: "Multiple Customers have the same public Customer ID.",
          });
        }
      }
      let matching = customers;
      const assignmentsByCustomer = new Map<
        string,
        Effect.Success<ReturnType<typeof readAssignments>>
      >();
      if (input.planIds !== undefined && input.planIds.length > 0) {
        matching = [];
        for (const customer of customers) {
          const assignments = yield* readAssignments(tx, tables, customer.id, asOf);
          let matches = false;
          for (const { assignment, state } of assignments) {
            if (state !== "current") continue;
            const planId = yield* readPlanId(tx, tables, assignment.planVersionId);
            if (input.planIds.includes(planId)) matches = true;
          }
          if (!matches) continue;
          assignmentsByCustomer.set(customer.id, assignments);
          matching.push(customer);
        }
      }
      const data: CustomerSummary[] = [];
      for (const customer of matching.slice(offset, offset + limit)) {
        const assignments =
          assignmentsByCustomer.get(customer.id) ??
          (yield* readAssignments(tx, tables, customer.id, asOf));
        data.push(yield* summarizeCustomer(tx, tables, reads, customer, assignments, asOf));
      }
      return {
        data,
        total: matching.length,
        hasMore: offset + data.length < matching.length,
        limit,
        offset,
      } satisfies Page<CustomerSummary>;
    }),
  );
}, Effect.mapError(mapAllowanceError));
