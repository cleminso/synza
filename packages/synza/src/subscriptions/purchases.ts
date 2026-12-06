import { Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import type { CustomerTables } from "#customers/profile.ts";

import type {
  PurchaseAssignmentFacts,
  PurchaseVersion,
  SubscriptionTables,
} from "./assignments.ts";
import type { PurchaseIntegration, PurchaseSelection } from "./selection.ts";
import { PurchaseError } from "./selection.ts";

export type PurchaseOperationFacts = {
  readonly id: string;
  readonly customerId: string;
  readonly planVersionId: string;
  readonly requestKey: string;
  readonly requestedTransition: "selectPlan" | "resume";
  readonly requestedPlanId: string | null;
  readonly outcome: "unresolved" | "scheduled" | "accepted" | "closedWithoutActivation";
  readonly sourceAssignmentId: string | null;
  readonly resultAssignmentId: string | null;
  readonly scheduledFor: Date | null;
  readonly admittedAt: Date;
  readonly replacementTiming: "immediate" | "periodEnd" | null;
  readonly hasBoundSource: boolean;
  readonly localOnly: boolean;
};

export type PurchaseDecision = {
  readonly now: Date;
  readonly outcome: "accepted" | "unresolved";
  readonly resultAssignmentId: string | null;
  readonly replacementTiming: "immediate" | "periodEnd" | null;
};

export type PurchaseRow = Pick<
  PurchaseOperationFacts,
  | "id"
  | "customerId"
  | "requestKey"
  | "planVersionId"
  | "sourceAssignmentId"
  | "outcome"
  | "resultAssignmentId"
  | "scheduledFor"
  | "admittedAt"
  | "replacementTiming"
> & { readonly terminalReason: string | null };

export type PurchaseCoreTables = Pick<CustomerTables, "synza_customers" | "synza_products"> &
  SubscriptionTables & {
    readonly synza_products: CustomerTables["synza_products"] & {
      where(filter: { id: { in: string[] } }): QueryBuilder<PurchaseVersion>;
    };
    readonly synza_subscriptions: SubscriptionTables["synza_subscriptions"] & {
      where(filter: {
        id: { in: string[] };
      }): ReturnType<SubscriptionTables["synza_subscriptions"]["where"]>;
    };
    readonly synza_purchases: TableProxy<
      PurchaseRow,
      Omit<
        PurchaseRow,
        | "id"
        | "terminalReason"
        | "sourceAssignmentId"
        | "resultAssignmentId"
        | "replacementTiming"
        | "scheduledFor"
      > & {
        readonly sourceAssignmentId?: string | null;
        readonly resultAssignmentId?: string | null;
        readonly terminalReason?: string | null;
        readonly replacementTiming?: "immediate" | "periodEnd" | null;
        readonly scheduledFor?: Date | null;
      }
    > & {
      where(
        filter:
          | { id: string | { in: string[] } }
          | { resultAssignmentId: string | { in: string[] } }
          | { customerId: string }
          | {
              customerId: string;
              requestKey: string;
            },
      ): QueryBuilder<PurchaseRow>;
    };
  };

// @lat: [[purchases#Identity and captured intent]]
// Exact retained versions own logical identity. Source linkage owns resume intent.
export const readPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  row: PurchaseRow,
  checkedTarget?: PurchaseVersion,
): Effect.fn.Return<
  PurchaseOperationFacts & {
    readonly target: PurchaseVersion;
    readonly sourceVersion: PurchaseVersion | undefined;
  },
  PurchaseError | JazzError
> {
  const targets = checkedTarget
    ? [checkedTarget]
    : yield* tx.all(tables.synza_products.where({ id: row.planVersionId }));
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
  const operation = yield* Effect.try({
    try: () => derivePurchase(row, targets, assignments, sourceVersions),
    catch: (error) => error as PurchaseError,
  });
  return { ...operation, target: targets[0]!, sourceVersion: sourceVersions[0] };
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
    target.id !== row.planVersionId ||
    (row.sourceAssignmentId !== null &&
      (assignments.length !== 1 ||
        !source ||
        source.id !== row.sourceAssignmentId ||
        source.customerId !== row.customerId ||
        sourceVersions.length !== 1 ||
        !sourceVersion ||
        sourceVersion.id !== source.planVersionId))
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

// @lat: [[purchases#Reentry and replay]]
// A retained outcome is not a new execution of its historical source.
export const findPurchases = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  customerId: string,
  requestKey: string,
) {
  const rows = yield* tx.all(tables.synza_purchases.where({ customerId, requestKey }));
  return yield* Effect.forEach(rows, (row) =>
    Effect.gen(function* () {
      const targets = yield* tx.all(tables.synza_products.where({ id: row.planVersionId }));
      const target = targets[0];
      if (targets.length !== 1 || !target)
        return yield* new PurchaseError({
          code: "OUTCOME_UNKNOWN",
          message: "Purchase evidence is incomplete.",
        });
      return { ...row, requestedPlanId: target.planId, target };
    }),
  );
});

export const listPurchases = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: PurchaseCoreTables,
  providerFacts: Pick<PurchaseIntegration<E>, "hasUnresolvedRequests">,
  customerId: string,
  excludedOperationId: string | undefined,
) {
  const rows = yield* tx.all(tables.synza_purchases.where({ customerId }));
  return yield* Effect.forEach(
    rows.filter((row) => row.id !== excludedOperationId),
    (row) =>
      Effect.gen(function* () {
        // Terminal business outcomes can still own an unfinished sender.
        // Inspect every retained owner, without auditing its source history.
        const hasUnresolvedRequests = yield* providerFacts.hasUnresolvedRequests(tx, row.id);
        return { ...row, hasUnresolvedRequests };
      }),
  );
});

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
    replacementTiming: decision.replacementTiming,
  });
  return derivePurchase(
    row,
    [selection.target],
    selection.source ? [{ ...selection.source, customerId: selection.customer.id }] : [],
    selection.sourceVersion ? [selection.sourceVersion] : [],
  );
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
