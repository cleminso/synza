import { Effect } from "effect";
import type { JazzError, JazzTransaction, JazzWriteRejected } from "jazz-tools/effect";
import type { QueryBuilder } from "jazz-tools";
import { findCustomer } from "../customer/customer.ts";
import { SynzaError } from "../error/synzaError.ts";
import {
  accountingEvents,
  currentAllowances,
  reconcileEntitlementAccounting,
  validateActivationCoverage,
  type Predecessor,
} from "./accounting.model.ts";
import { accountingError, mapAllowanceError } from "./entitlement.model.ts";
import type {
  AllowanceTables,
  AssignmentAllowanceTables,
  Assignment,
  Entitlement,
  Inclusion,
} from "./entitlement.tables.ts";
import { nonnegativeCounter } from "../jazz/quantity.ts";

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
    readonly sequence: bigint;
  },
) {
  const completed = new Map<string, Entitlement>();
  const visiting = new Set<string>();
  let changed = false;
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
  const persist = Effect.fnUntraced(function* (row: Entitlement) {
    yield* tx.update(tables.synza_entitlements, row.id, {
      predecessorEntitlementId: row.predecessorEntitlementId,
      limit: row.limit,
      anchorAt: row.anchorAt,
      periodId: row.periodId,
      periodOrdinal: row.periodOrdinal,
      baseConsumed: row.baseConsumed,
      accountingEvents: row.accountingEvents,
      updatedAt: options.asOf,
    });
    completed.set(row.id, row);
    changed = true;
  });
  const visit = Effect.fnUntraced(function* (
    original: Entitlement,
    asOf: Date,
  ): Effect.fn.Return<Entitlement, SynzaError | JazzError | JazzWriteRejected> {
    const cached = completed.get(original.id);
    if (cached !== undefined) return cached;
    if (visiting.has(original.id)) return yield* Effect.fail(accountingError());
    visiting.add(original.id);
    const assignment = yield* assignmentFor(original.subscriptionId);
    const inclusion = yield* inclusionFor(original.productFeatureId);
    let predecessor: Predecessor | undefined;
    const events = yield* Effect.try({
      try: () => accountingEvents(original),
      catch: () => accountingError(),
    });
    if (
      events.length === 0 &&
      inclusion.replacementPolicy === "continue" &&
      assignment.sourceAssignmentId !== null &&
      assignment.effectiveAt !== null &&
      assignment.activationSequence !== null
    ) {
      const sourceAssignment = yield* assignmentFor(assignment.sourceAssignmentId);
      // @lat: [[subscriptions#External changes]]
      // Verified termination can shorten an already captured predecessor later
      // in business order. A shared-boundary end still needs the original order.
      if (
        sourceAssignment.endedAt === null ||
        sourceAssignment.endedAt > assignment.effectiveAt ||
        sourceAssignment.endSequence === null ||
        (sourceAssignment.endedAt.getTime() === assignment.effectiveAt.getTime() &&
          sourceAssignment.endSequence > assignment.activationSequence)
      ) {
        return yield* Effect.fail(accountingError());
      }
      const matches = yield* tx.all(
        tables.synza_entitlements.where({
          subscriptionId: sourceAssignment.id,
          featureId: original.featureId,
        }),
      );
      if (matches.length > 1 || sourceAssignment.customerId !== original.customerId)
        return yield* Effect.fail(accountingError());
      const source = matches[0];
      if (source !== undefined) {
        predecessor = {
          // Preflight future Continue terms without earning future allocations.
          entitlement: yield* visit(
            source,
            new Date(Math.min(asOf.getTime(), assignment.effectiveAt.getTime())),
          ),
          resetInterval: (yield* inclusionFor(source.productFeatureId)).resetInterval,
        };
      }
    }
    const reconciled = yield* Effect.try({
      try: () =>
        reconcileEntitlementAccounting(
          original,
          assignment,
          inclusion,
          { ...options, asOf, predecessor },
          events,
        ),
      catch: (error) => (error instanceof SynzaError ? error : accountingError()),
    });
    if (reconciled.sourceCorrection !== undefined) yield* persist(reconciled.sourceCorrection);
    if (reconciled.entitlement !== original) yield* persist(reconciled.entitlement);
    visiting.delete(original.id);
    completed.set(original.id, reconciled.entitlement);
    return reconciled.entitlement;
  });
  const roots: Entitlement[] = [];
  for (const row of options.entitlements) {
    const assignment = yield* assignmentFor(row.subscriptionId);
    // @lat: [[subscriptions#Same-Plan resume]]
    // Retired future targets can match the ending query before their original
    // boundary. They have no eligible interval and must not preflight a restored
    // source or initialize target accounting.
    if (
      assignment.phase === "ended" &&
      assignment.effectiveAt !== null &&
      assignment.endedAt?.getTime() === assignment.effectiveAt.getTime()
    )
      continue;
    roots.push(row);
    yield* visit(row, options.asOf);
  }
  return {
    entitlements: roots.map((row) => completed.get(row.id) ?? row),
    assignmentRows,
    termRows,
    changed,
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
    readonly sequence: bigint;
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
      .include({ subscription: tables.synza_subscriptions.where({ phase: "assigned" }) })
      .requireIncludes(),
  );
  const ending = yield* tx.all(
    roots
      .include({
        subscription: tables.synza_subscriptions.where({
          phase: "ended",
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
    try: () => ({
      ...currentAllowances(
        reconciled.entitlements,
        reconciled.assignmentRows,
        reconciled.termRows,
        options.asOf,
      ),
      changed: reconciled.changed,
    }),
    catch: () => accountingError(),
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
  if (
    assignments.length !== 1 ||
    assignment === undefined ||
    assignment.activationSequence === null ||
    assignment.effectiveAt === null ||
    assignment.activationAcceptedAt === null ||
    assignment.phase === "scheduled"
  )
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
  const sequence = yield* Effect.try({
    try: () => {
      validateActivationCoverage(assignment);
      nonnegativeCounter(assignment.activationSequence!);
      return nonnegativeCounter(customer.billingSequence);
    },
    catch: () => accountingError(),
  });
  if (sequence < assignment.activationSequence) return yield* Effect.fail(accountingError());
  const terms = yield* tx.all(
    tables.synza_product_features.where({ planVersionId: assignment.planVersionId }),
  );
  const entitlements = [
    ...(yield* tx.all(tables.synza_entitlements.where({ subscriptionId: assignment.id }))),
  ];
  const features = new Set<string>();
  let inserted = false;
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
          recordedAt: options.asOf,
          updatedAt: options.asOf,
        }),
      );
      inserted = true;
    }
  }
  if (entitlements.some((row) => !features.has(row.featureId)))
    return yield* Effect.fail(accountingError());
  const reconciled = yield* reconcileEntitlements(tx, tables, {
    entitlements,
    asOf: options.asOf,
    sequence,
  });
  return { changed: inserted || reconciled.changed };
}, Effect.mapError(mapAllowanceError));
