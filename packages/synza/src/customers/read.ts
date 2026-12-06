import { DateTime, Effect, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { accountingError, invalidInput, mapAllowanceError } from "#allowances/accounting.ts";
import { reconcileEntitlements } from "#allowances/evaluate.ts";
import type { AllowanceTables, Assignment, Entitlement } from "#allowances/evaluate.ts";
import type { BillingReads, Page, SubscriptionObservation } from "#billing/read.ts";
import type { ResetInterval } from "#catalog/declarations.ts";
import { billingTransaction } from "#jazz/billingTransaction.ts";
import { assignmentStateAt } from "#subscriptions/assignments.ts";
import type { SubscriptionTables } from "#subscriptions/assignments.ts";
import type { PurchaseCoreTables } from "#subscriptions/purchases.ts";

import {
  CustomerError,
  CustomerIdSchema,
  findCustomer,
  customerProfile,
  type CustomerProfile,
  type CustomerRow,
  type CustomerTables,
} from "./profile.ts";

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
} & Pick<PurchaseCoreTables, "synza_purchases">;
export type CustomerSubscriptionTables = Pick<
  SubscriptionTables,
  "synza_products" | "synza_subscriptions"
> &
  Pick<CustomerTables, "synza_customers"> &
  Pick<PurchaseCoreTables, "synza_purchases">;

const readPlanId = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<CustomerSubscriptionTables, "synza_products">,
  planVersionId: string,
  planIds: Map<string, string>,
) {
  const cached = planIds.get(planVersionId);
  if (cached !== undefined) return cached;
  const plans = yield* tx.all(tables.synza_products.where({ id: planVersionId }));
  if (plans.length !== 1) return yield* Effect.fail(accountingError());
  const planId = plans[0]!.planId;
  planIds.set(planVersionId, planId);
  return planId;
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
        .filter(
          (entry) => entry.state !== "ended" || entry.assignment.acceptedFuturePurchaseId !== null,
        ),
    catch: mapAllowanceError,
  });
});

const summarizeSubscriptions = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<CustomerSubscriptionTables, "synza_products" | "synza_purchases">,
  reads: Pick<BillingReads, "subscriptions">,
  customerRowId: string,
  assignments: Readonly<Effect.Success<ReturnType<typeof readAssignments>>>,
  planIds: Map<string, string>,
) {
  const observations = yield* reads.subscriptions(
    tx,
    customerRowId,
    assignments.map(({ assignment }) => assignment),
  );
  const subscriptions: SubscriptionSummary[] = [];
  for (const { assignment, state } of assignments) {
    const planId = yield* readPlanId(tx, tables, assignment.planVersionId, planIds);
    const observation = observations.get(assignment.id);
    if (state !== "ended")
      subscriptions.push({
        planId,
        phase: state === "current" ? "assigned" : "scheduled",
        scheduledFor: null,
        billingStatus: observation?.billingStatus ?? null,
        currentPeriodStart: observation?.currentPeriodStart ?? null,
        currentPeriodEnd: observation?.currentPeriodEnd ?? null,
        cancelAtPeriodEnd: observation?.cancelAtPeriodEnd ?? null,
      });
    if (assignment.acceptedFuturePurchaseId !== null) {
      const rows = yield* tx.all(
        tables.synza_purchases.where({ id: assignment.acceptedFuturePurchaseId }),
      );
      const future = rows[0];
      if (
        rows.length !== 1 ||
        !future ||
        future.customerId !== customerRowId ||
        future.sourceAssignmentId !== assignment.id ||
        future.outcome !== "scheduled" ||
        future.resultAssignmentId !== null ||
        future.scheduledFor === null
      ) {
        return yield* Effect.fail(accountingError());
      }
      const futurePlanId = yield* readPlanId(tx, tables, future.planVersionId, planIds);
      subscriptions.push({
        planId: futurePlanId,
        phase: "scheduled",
        scheduledFor: future.scheduledFor,
        billingStatus: null,
        currentPeriodStart: null,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: null,
      });
    }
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
      return yield* summarizeSubscriptions(tx, tables, reads, customer.id, assignments, new Map());
    }),
  );
});

const summarizeCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CustomerQueryTables,
  reads: Pick<BillingReads, "subscriptions">,
  customer: CustomerRow,
  assignments: readonly {
    readonly assignment: Assignment;
    readonly state: "current" | "future" | "ended";
  }[],
  asOf: Date,
  planIds: Map<string, string>,
  featureIds: Map<string, string>,
) {
  const profile = yield* Effect.try({
    try: () => customerProfile(customer),
    catch: mapAllowanceError,
  });
  const subscriptions = yield* summarizeSubscriptions(
    tx,
    tables,
    reads,
    customer.id,
    assignments,
    planIds,
  );
  const entitlements: EntitlementSummary[] = [];
  if (customer.removalId === null) {
    const roots: Entitlement[] = [];
    // Future selections have no assignment or allocation to reconcile.
    for (const { assignment } of assignments) {
      if (assignment.effectiveAt === null) continue;
      roots.push(
        ...(yield* tx.all(tables.synza_entitlements.where({ subscriptionId: assignment.id }))),
      );
    }
    const reconciled = yield* reconcileEntitlements(tx, tables, {
      entitlements: roots,
      asOf,
      assignmentRows: new Map(assignments.map(({ assignment }) => [assignment.id, assignment])),
    });
    for (const row of reconciled.entitlements) {
      const terms = reconciled.termRows.get(row.productFeatureId)!;
      const allocation = reconciled.allowances.get(row.id);
      if (allocation === undefined) continue;
      let featureId = featureIds.get(row.featureId);
      if (featureId === undefined) {
        const features = yield* tx.all(tables.synza_features.where({ id: row.featureId }));
        if (features.length !== 1) return yield* Effect.fail(accountingError());
        featureId = features[0]!.featureId;
        featureIds.set(row.featureId, featureId);
      }
      if (allocation.kind === "boolean") entitlements.push({ featureId, kind: "boolean" });
      else {
        if (terms.limit === null || terms.resetInterval === null)
          return yield* Effect.fail(accountingError());
        entitlements.push({
          featureId,
          kind: "metered",
          limit: terms.limit,
          resetInterval: terms.resetInterval,
          resetAt: allocation.resetAt,
          remaining: allocation.remaining,
        });
      }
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
      return yield* summarizeCustomer(
        tx,
        tables,
        reads,
        customer,
        assignments,
        asOf,
        new Map(),
        new Map(),
      );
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
      const planIds = new Map<string, string>();
      const featureIds = new Map<string, string>();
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
            const planId = yield* readPlanId(tx, tables, assignment.planVersionId, planIds);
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
        data.push(
          yield* summarizeCustomer(
            tx,
            tables,
            reads,
            customer,
            assignments,
            asOf,
            planIds,
            featureIds,
          ),
        );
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
