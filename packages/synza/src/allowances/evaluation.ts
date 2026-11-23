import { Effect } from "effect";
import type { JazzError, JazzTransaction, JazzWriteRejected } from "jazz-tools/effect";
import { findCustomer } from "../customers/customer.ts";
import { SynzaError } from "../error/synzaError.ts";
import {
  accountingEvents,
  allowanceAt,
  reconcileEntitlementAccounting,
  type Predecessor,
  type MeteredAllowance,
} from "./accounting.ts";
import { accountingError } from "./allowance.ts";
import type { AllowanceTables, Assignment, Entitlement, Inclusion } from "./allowance.storage.ts";

export const requireCustomer = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AllowanceTables,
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
  tables: AllowanceTables,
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
      assignment.effectiveAt <= asOf &&
      assignment.activationSequence !== null
    ) {
      const sourceAssignment = yield* assignmentFor(assignment.sourceAssignmentId);
      if (
        sourceAssignment.endedAt === null ||
        sourceAssignment.endedAt > assignment.effectiveAt ||
        sourceAssignment.endSequence === null ||
        sourceAssignment.endSequence > assignment.activationSequence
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
          entitlement: yield* visit(source, assignment.effectiveAt),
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
  for (const row of options.entitlements) yield* visit(row, options.asOf);
  return {
    entitlements: options.entitlements.map((row) => completed.get(row.id) ?? row),
    assignmentRows,
    termRows,
    changed,
  };
});

export const evaluateAllowances = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: AllowanceTables,
  options: {
    readonly customerRowId: string;
    readonly featureRowId: string;
    readonly asOf: Date;
    readonly sequence: bigint;
  },
) {
  const rows = yield* tx.all(
    // @lat: [[schema#Representation status#Accounting query validation]]
    // Require the relation to exclude ended roots, not merely omit their included data.
    // Ended predecessors and explicit historical repair use their own scoped reads.
    tables.synza_entitlements
      .where({
        customerId: options.customerRowId,
        featureId: options.featureRowId,
      })
      .include({ subscription: tables.synza_subscriptions.where({ phase: "assigned" }) })
      .requireIncludes(),
  );
  const reconciled = yield* reconcileEntitlements(tx, tables, { ...options, entitlements: rows });
  return yield* Effect.try({
    try: () => {
      const allocations: MeteredAllowance[] = [];
      let booleanAccess = false;
      for (const row of reconciled.entitlements) {
        const assignment = reconciled.assignmentRows.get(row.subscriptionId);
        const terms = reconciled.termRows.get(row.productFeatureId);
        if (assignment === undefined || terms === undefined) throw accountingError();
        const allowance = allowanceAt(row, assignment, terms, options.asOf);
        if (allowance?.kind === "boolean") booleanAccess = true;
        else if (allowance !== undefined) allocations.push(allowance);
      }
      // @lat: [[allowances#Consumption ordering]]
      allocations.sort(
        (a, b) =>
          a.resetAt.getTime() - b.resetAt.getTime() ||
          a.allocationAt.getTime() - b.allocationAt.getTime() ||
          (a.allocationId < b.allocationId ? -1 : a.allocationId > b.allocationId ? 1 : 0),
      );
      return { allocations, booleanAccess, changed: reconciled.changed };
    },
    catch: () => accountingError(),
  });
});
