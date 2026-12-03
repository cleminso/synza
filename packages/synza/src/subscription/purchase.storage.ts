import { Effect } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { PurchaseError } from "./purchase.model.ts";
import { selectPaidPurchaseTransition } from "./purchase.policy.ts";
import type {
  PurchaseCoreTables,
  PurchaseDecision,
  PurchaseIntegration,
  PurchaseOperationFacts,
  PurchaseRow,
  PurchaseSelection,
  PurchaseStore,
  PurchaseVersion,
  PurchaseAssignmentFacts,
} from "./purchaseIntegration.model.ts";

// @lat: [[purchases#Identity and captured intent]]
// Exact retained versions own logical identity. Source linkage owns resume intent.
export const readPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  row: PurchaseRow,
): Effect.fn.Return<PurchaseOperationFacts, PurchaseError | JazzError> {
  const targets = yield* tx.all(tables.synza_products.where({ id: row.planVersionId }));
  const target = targets[0];
  const assignments =
    row.sourceAssignmentId === null
      ? []
      : yield* tx.all(tables.synza_subscriptions.where({ id: row.sourceAssignmentId }));
  const source = assignments[0];
  const sourceVersions = source
    ? source.planVersionId === target?.id
      ? targets
      : yield* tx.all(tables.synza_products.where({ id: source.planVersionId }))
    : [];
  return yield* Effect.try({
    try: () => derivePurchase(row, targets, assignments, sourceVersions),
    catch: (error) => error as PurchaseError,
  });
});

export function derivePurchase(
  row: PurchaseRow,
  targets: readonly PurchaseVersion[],
  assignments: readonly (PurchaseAssignmentFacts & { readonly customerId: string })[],
  sourceVersions: readonly PurchaseVersion[],
): PurchaseOperationFacts {
  const target = targets[0];
  const source = assignments[0];
  const sourceVersion = sourceVersions[0];
  if (
    targets.length !== 1 ||
    !target ||
    (row.sourceAssignmentId !== null &&
      (assignments.length !== 1 ||
        !source ||
        source.customerId !== row.customerId ||
        sourceVersions.length !== 1 ||
        !sourceVersion))
  ) {
    throw new PurchaseError({
      code: "OUTCOME_UNKNOWN",
      message: "Purchase evidence is incomplete.",
    });
  }
  const resume =
    row.sourceAssignmentId !== null &&
    (row.sourceAssignmentId === row.resultAssignmentId ||
      (row.outcome === "unresolved" && source?.planVersionId === row.planVersionId));
  const hasBoundSource = sourceVersion?.amountMinor != null;
  return {
    ...row,
    requestedPlanId: target.planId,
    requestedTransition: resume ? "resume" : "selectPlan",
    hasBoundSource,
    localOnly: !resume && !hasBoundSource && target.amountMinor === null,
  };
}

export function purchaseStore<E>(
  tables: PurchaseCoreTables,
  integration: Pick<PurchaseIntegration<E>, "readSource" | "hasUnresolvedRequests">,
) {
  const store: PurchaseStore<E | PurchaseError | JazzError> = {
    find: Effect.fnUntraced(function* (tx, customerId, requestKey) {
      const rows = yield* tx.all(tables.synza_purchases.where({ customerId, requestKey }));
      // @lat: [[purchases#Reentry and replay]]
      // A retained outcome is not a new execution of its historical source.
      return yield* Effect.forEach(rows, (row) =>
        Effect.gen(function* () {
          const targets = yield* tx.all(tables.synza_products.where({ id: row.planVersionId }));
          const target = targets[0];
          if (targets.length !== 1 || !target)
            return yield* new PurchaseError({
              code: "OUTCOME_UNKNOWN",
              message: "Purchase evidence is incomplete.",
            });
          return { ...row, requestedPlanId: target.planId };
        }),
      );
    }),
    list: Effect.fnUntraced(function* (tx, customerId, excludedOperationId) {
      const rows = yield* tx.all(tables.synza_purchases.where({ customerId }));
      return yield* Effect.forEach(
        rows.filter((row) => row.id !== excludedOperationId),
        (row) =>
          Effect.gen(function* () {
            // Terminal business outcomes can still own an unfinished sender.
            // Inspect every retained owner, without auditing its source history.
            const hasUnresolvedRequests = yield* integration.hasUnresolvedRequests(tx, row.id);
            return { ...row, hasUnresolvedRequests };
          }),
      );
    }),
    readSource: integration.readSource,
  };
  return store;
}

export const insertPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  selection: PurchaseSelection,
  decision: PurchaseDecision,
) {
  const row = yield* tx.insert(tables.synza_purchases, {
    customerId: selection.customer.id,
    requestKey: selection.requestKey,
    planVersionId: selection.target.id,
    sourceAssignmentId: selection.source?.id ?? null,
    outcome: decision.outcome,
    resultAssignmentId: decision.resultAssignmentId,
    admittedAt: decision.now,
    replacementTiming:
      !selection.samePlan &&
      selection.sourceVersion?.amountMinor != null &&
      selection.target.amountMinor !== null &&
      selection.sourceVersion.currency === selection.target.currency
        ? selectPaidPurchaseTransition(selection.sourceVersion, selection.target, false) ===
          "upgrade"
          ? "immediate"
          : "periodEnd"
        : null,
  });
  return yield* readPurchase(tx, tables, row);
});

// @lat: [[purchases#Retention and closure]]
// Update only the retained result. Admission chronology and captured intent never change.
export const recordPurchaseOutcome = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<PurchaseCoreTables, "synza_purchases">,
  operationId: string,
  result: {
    readonly outcome: PurchaseRow["outcome"];
    readonly resultAssignmentId: string | null;
    readonly terminalReason?: string | null | undefined;
  },
) {
  yield* tx.update(tables.synza_purchases, operationId, result);
});
