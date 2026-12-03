import { Effect } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import { findCustomer } from "#customer/customer.ts";
import { SynzaError } from "#error/synzaError.ts";

import {
  currentAllowances,
  reconcileEntitlementAccounting,
  validateActivationCoverage,
} from "./accounting.model.ts";
import { accountingError, mapAllowanceError } from "./entitlement.model.ts";
import type {
  AllowanceTables,
  AssignmentAllowanceTables,
  Assignment,
  Entitlement,
  Inclusion,
} from "./entitlement.tables.ts";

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
export const reconcileEntitlements = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AssignmentAllowanceTables,
  options: {
    readonly entitlements: readonly Entitlement[];
    readonly asOf: Date;
  },
) {
  const assignmentRows = new Map<string, Assignment>();
  const termRows = new Map<string, Inclusion>();
  const assignmentFor = Effect.fnUntraced(function* (id: string) {
    const cached = assignmentRows.get(id);
    if (cached !== undefined) return cached;
    const matches = yield* tx.all(tables.synza_subscriptions.where({ id }));
    const row = matches[0];
    if (matches.length !== 1 || row === undefined) return yield* Effect.fail(accountingError());
    assignmentRows.set(id, row);
    return row;
  });
  const inclusionFor = Effect.fnUntraced(function* (id: string) {
    const cached = termRows.get(id);
    if (cached !== undefined) return cached;
    const matches = yield* tx.all(tables.synza_product_features.where({ id }));
    const row = matches[0];
    if (matches.length !== 1 || row === undefined) return yield* Effect.fail(accountingError());
    termRows.set(id, row);
    return row;
  });
  const entitlements: Entitlement[] = [];
  for (const original of options.entitlements) {
    const assignment = yield* assignmentFor(original.subscriptionId);
    // @lat: [[subscriptions#Same-Plan resume]]
    // Retired future targets have no eligible interval and must not initialize accounting.
    if (
      assignment.effectiveAt !== null &&
      assignment.endedAt?.getTime() === assignment.effectiveAt.getTime()
    )
      continue;
    const inclusion = yield* inclusionFor(original.productFeatureId);
    const reconciled = yield* Effect.try({
      try: () =>
        reconcileEntitlementAccounting(original, assignment, inclusion, {
          asOf: options.asOf,
        }),
      catch: (error) => (error instanceof SynzaError ? error : accountingError()),
    });
    if (reconciled !== original) {
      yield* tx.update(tables.synza_entitlements, reconciled.id, {
        anchorAt: reconciled.anchorAt,
        periodId: reconciled.periodId,
        periodOrdinal: reconciled.periodOrdinal,
        baseConsumed: reconciled.baseConsumed,
        periodGranted: reconciled.periodGranted,
      });
    }
    entitlements.push(reconciled);
  }
  return {
    entitlements,
    assignmentRows,
    termRows,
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
  // @lat: [[schema#Representation status#Accounting query validation]]
  // An early accepted replacement can end its source at a future instant.
  // Keep that source until its cutoff without loading fully ended history.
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
  const ending = yield* tx.all(
    roots
      .include({
        subscription: tables.synza_subscriptions.where({
          effectiveAt: { isNull: false },
          endedAt: { gt: options.asOf },
        }),
      })
      .requireIncludes(),
  );
  const reconciled = yield* reconcileEntitlements(tx, tables, {
    ...options,
    entitlements: [...assigned, ...ending],
  });
  return yield* Effect.try({
    try: () =>
      currentAllowances(
        reconciled.entitlements,
        reconciled.assignmentRows,
        reconciled.termRows,
        options.asOf,
      ),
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
    asOf: options.asOf,
  });
}, Effect.mapError(mapAllowanceError));
