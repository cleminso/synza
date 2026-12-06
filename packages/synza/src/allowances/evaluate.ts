import { Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import type { ResetInterval } from "#catalog/declarations.ts";
import { findCustomer } from "#customers/profile.ts";
import type { CustomerTables } from "#customers/profile.ts";
import { SynzaError } from "#errors/synzaError.ts";

import {
  currentAllowances,
  reconcileEntitlementAccounting,
  validateActivationCoverage,
  accountingError,
  mapAllowanceError,
} from "./accounting.ts";

type Table<
  Row extends { readonly id: string },
  Insert,
  Filter,
  Query = QueryBuilder<Row>,
> = TableProxy<Row, Insert> & { where(filter: Filter): Query };

export type Assignment = {
  readonly id: string;
  readonly customerId: string;
  readonly planVersionId: string;
  readonly sourceAssignmentId: string | null;
  readonly acceptedFuturePurchaseId: string | null;
  readonly effectiveAt: Date | null;
  readonly endedAt: Date | null;
  readonly coverageStartsAt: Date | null;
  readonly coverageEndsAt: Date | null;
};
export type Inclusion = {
  readonly id: string;
  readonly planVersionId: string;
  readonly featureId: string;
  readonly limit: bigint | null;
  readonly resetInterval: ResetInterval | null;
};
export type Entitlement = {
  readonly id: string;
  readonly customerId: string;
  readonly subscriptionId: string;
  readonly productFeatureId: string;
  readonly featureId: string;
  readonly anchorAt: Date | null;
  readonly periodOrdinal: bigint | null;
  readonly baseConsumed: bigint | null;
};
type OptionalEntitlementFields = Pick<Entitlement, "anchorAt" | "periodOrdinal" | "baseConsumed">;
export type Receipt = {
  readonly id: string;
  readonly customerId: string;
  readonly attemptId: string;
  readonly featureId: string;
  readonly amount: bigint;
  readonly success: boolean;
};
// Infer native relation metadata from the subscription query, not its include consumer.
type EntitlementQuery<SubscriptionQuery extends QueryBuilder<Assignment>> =
  QueryBuilder<Entitlement> & {
    include(relations: {
      readonly subscription: NoInfer<SubscriptionQuery>;
    }): QueryBuilder<Entitlement> & {
      requireIncludes(): QueryBuilder<Entitlement>;
    };
  };
type EntitlementTable<Query = QueryBuilder<Entitlement>> = Table<
  Entitlement,
  Omit<Entitlement, "id" | keyof OptionalEntitlementFields> & Partial<OptionalEntitlementFields>,
  | { customerId: string }
  | { customerId: string; featureId: string }
  | { subscriptionId: string }
  | { subscriptionId: string; featureId: string },
  Query
>;
// Native callers infer their query type; the default preserves legacy row-only builders.
export type AllowanceTables<
  SubscriptionQuery extends QueryBuilder<Assignment> = QueryBuilder<Assignment>,
> = Pick<CustomerTables, "synza_customers"> & {
  readonly synza_features: Table<
    { readonly id: string; readonly featureId: string; readonly kind: "boolean" | "metered" },
    unknown,
    { featureId: string } | { id: string }
  >;
  readonly synza_subscriptions: Table<
    Assignment,
    unknown,
    | { customerId: string }
    | { id: string }
    | { effectiveAt: { isNull: false }; endedAt: { isNull: true } }
    | { effectiveAt: { isNull: false }; endedAt: { gt: Date } },
    SubscriptionQuery
  >;
  readonly synza_product_features: Table<
    Inclusion,
    unknown,
    { planVersionId: string } | { id: string }
  >;
  readonly synza_entitlements: EntitlementTable<EntitlementQuery<SubscriptionQuery>>;
  readonly synza_report_receipts: Table<
    Receipt,
    Omit<Receipt, "id">,
    { customerId: string; attemptId: string } | { customerId: string }
  >;
};

// Reconciliation does not use relational includes or reporting receipts.
export type AssignmentAllowanceTables = Pick<
  AllowanceTables,
  "synza_customers" | "synza_subscriptions" | "synza_product_features"
> & { readonly synza_entitlements: EntitlementTable };

export const requireCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<AllowanceTables, "synza_customers">,
  customerId: string,
) {
  const customer = yield* findCustomer(tx, tables.synza_customers, customerId);
  if (!customer) {
    return yield* Effect.fail(
      new SynzaError({ code: "NOT_FOUND", message: "Customer not found." }),
    );
  }
  return customer;
});

// Reads and writes use the caller's transaction. This helper never accepts it.
// Supplied maps are complete checked relations from this attempt, after relevant writes.
export const reconcileEntitlements = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentAllowanceTables,
  options: {
    readonly entitlements: readonly Entitlement[];
    readonly asOf: Date;
    readonly assignmentRows?: ReadonlyMap<string, Assignment> | undefined;
    readonly termRows?: ReadonlyMap<string, Inclusion> | undefined;
  },
) {
  const assignmentRows = new Map(options.assignmentRows);
  const termRows = new Map(options.termRows);
  const assignmentFor = Effect.fnUntraced(function* (id: string) {
    const cached = assignmentRows.get(id);
    if (cached !== undefined) return cached;
    if (options.assignmentRows !== undefined) return yield* Effect.fail(accountingError());
    const matches = yield* tx.all(tables.synza_subscriptions.where({ id }));
    const row = matches[0];
    if (matches.length !== 1 || row === undefined) return yield* Effect.fail(accountingError());
    assignmentRows.set(id, row);
    return row;
  });
  const inclusionFor = Effect.fnUntraced(function* (id: string) {
    const cached = termRows.get(id);
    if (cached !== undefined) return cached;
    if (options.termRows !== undefined) return yield* Effect.fail(accountingError());
    const matches = yield* tx.all(tables.synza_product_features.where({ id }));
    const row = matches[0];
    if (matches.length !== 1 || row === undefined) return yield* Effect.fail(accountingError());
    termRows.set(id, row);
    return row;
  });
  const entitlements: Entitlement[] = [];
  const allowances = new Map<
    string,
    ReturnType<typeof reconcileEntitlementAccounting>["allowance"]
  >();
  for (const original of options.entitlements) {
    const assignment = yield* assignmentFor(original.subscriptionId);
    const inclusion = yield* inclusionFor(original.productFeatureId);
    const reconciled = yield* Effect.try({
      try: () =>
        reconcileEntitlementAccounting(original, assignment, inclusion, {
          asOf: options.asOf,
        }),
      catch: (error) => (error instanceof SynzaError ? error : accountingError()),
    });
    const row = reconciled.entitlement;
    if (row !== original) {
      yield* tx.update(tables.synza_entitlements, row.id, {
        anchorAt: row.anchorAt,
        periodOrdinal: row.periodOrdinal,
        baseConsumed: row.baseConsumed,
      });
    }
    entitlements.push(row);
    allowances.set(row.id, reconciled.allowance);
  }
  return {
    entitlements,
    assignmentRows,
    termRows,
    allowances,
  };
});

export const evaluateAllowances = Effect.fnUntraced(function* <
  SubscriptionQuery extends QueryBuilder<Assignment>,
>(
  tx: JazzTransaction,
  tables: AllowanceTables<SubscriptionQuery>,
  options: {
    readonly customerRowId: string;
    readonly featureRowId: string;
    readonly asOf: Date;
  },
) {
  const roots = tables.synza_entitlements.where({
    customerId: options.customerRowId,
    featureId: options.featureRowId,
  });
  const assigned = yield* tx.all(
    roots
      .include({
        subscription: tables.synza_subscriptions.where({
          effectiveAt: { isNull: false },
          endedAt: { isNull: true },
        }),
      })
      .requireIncludes(),
  );
  const reconciled = yield* reconcileEntitlements(tx, tables, {
    ...options,
    entitlements: assigned,
  });
  return yield* Effect.try({
    try: () => currentAllowances([...reconciled.allowances.values()]),
    catch: mapAllowanceError,
  });
});

// @lat: [[storage#Allowance evaluation]]
// Subscriptions stages verified acceptance first, then calls this in the same
// serializable transaction. This seam neither verifies payment nor accepts writes.
export const reconcileAssignmentAllowances = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentAllowanceTables,
  options: { readonly assignmentId: string; readonly asOf: Date },
) {
  const assignments = yield* tx.all(tables.synza_subscriptions.where({ id: options.assignmentId }));
  const assignment = assignments[0];
  if (assignments.length !== 1 || assignment === undefined || assignment.effectiveAt === null)
    return yield* Effect.fail(accountingError());
  const customers = yield* tx.all(tables.synza_customers.where({ id: assignment.customerId }));
  const customer = customers[0];
  if (customers.length !== 1 || customer === undefined)
    return yield* Effect.fail(accountingError());
  if (customer.removalId !== null) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
    );
  }
  yield* reconcileAcceptedAssignmentAllowances(tx, tables, assignment, options.asOf);
}, Effect.mapError(mapAllowanceError));

// Internal acceptance seam: Subscriptions supplies the checked row after its writes.
// Customer lifecycle was checked in the same serializable attempt.
export const reconcileAcceptedAssignmentAllowances = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentAllowanceTables,
  assignment: Assignment,
  asOf: Date,
) {
  if (assignment.effectiveAt === null) return yield* Effect.fail(accountingError());
  yield* Effect.try({
    try: () => validateActivationCoverage(assignment),
    catch: () => accountingError(),
  });
  const terms = yield* tx.all(
    tables.synza_product_features.where({ planVersionId: assignment.planVersionId }),
  );
  const entitlements = [
    ...(yield* tx.all(tables.synza_entitlements.where({ subscriptionId: assignment.id }))),
  ];
  const features = new Set<string>();
  for (const inclusion of terms) {
    if (features.has(inclusion.featureId)) return yield* Effect.fail(accountingError());
    features.add(inclusion.featureId);
    const matches = entitlements.filter((row) => row.featureId === inclusion.featureId);
    if (matches.length > 1) return yield* Effect.fail(accountingError());
    if (matches.length === 0) {
      entitlements.push(
        yield* tx.insert(tables.synza_entitlements, {
          customerId: assignment.customerId,
          subscriptionId: assignment.id,
          productFeatureId: inclusion.id,
          featureId: inclusion.featureId,
        }),
      );
    }
  }
  if (entitlements.some((row) => !features.has(row.featureId)))
    return yield* Effect.fail(accountingError());
  yield* reconcileEntitlements(tx, tables, {
    entitlements,
    asOf,
    assignmentRows: new Map([[assignment.id, assignment]]),
    termRows: new Map(terms.map((term) => [term.id, term])),
  });
}, Effect.mapError(mapAllowanceError));
