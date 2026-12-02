import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { BillingReads, SubscriptionObservation } from "synza/billing";
import { billingOperationError, SynzaError } from "synza/error";

import {
  acceptedCreators,
  readAcceptedCreators,
  type PurchaseReaderTables,
} from "./purchaseReader.storage.ts";
import {
  readAppliedTerms,
  readObservedPeriod,
  type AppliedColumns,
  type PeriodColumns,
} from "./subscriptionFacts.ts";

type SubscriptionRow = AppliedColumns &
  PeriodColumns & {
    readonly planVersionId: string;
    readonly resultAssignmentId: string | null;
    readonly subscriptionId: string | null;
    readonly outcome: string;
    readonly status: string | null;
    readonly cancelAtPeriodEnd: boolean | null;
  };

export type SubscriptionReadTables = PurchaseReaderTables;

const invalidObservation = () =>
  new SynzaError({
    code: "INTERNAL_ERROR",
    message: "Stored subscription observations are ambiguous or invalid.",
  });

const observation = Effect.fnUntraced(function* (row: SubscriptionRow) {
  const item = yield* Effect.try({
    try: () => {
      readAppliedTerms(row);
      return readObservedPeriod(row);
    },
    catch: invalidObservation,
  });
  return {
    billingStatus: row.status,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    currentPeriodStart: item?.periodStartAt ?? null,
    currentPeriodEnd: item?.periodEndAt ?? null,
  } satisfies SubscriptionObservation;
}, Effect.mapError(invalidObservation));

// @lat: [[billingReads#Customer summaries]]
// An accepted result binding identifies the exact assignment. Shared provider
// identity and pending source links do not identify a scheduled target's facts.
export function makeSubscriptionRead(
  tables: SubscriptionReadTables,
): BillingReads["subscriptions"] {
  return Effect.fnUntraced(function* (
    tx: JazzTransaction,
    customerRowId: string,
    assignments: readonly { readonly id: string; readonly planVersionId: string }[],
  ) {
    const result = new Map<string, SubscriptionObservation>();
    if (assignments.length === 0) return result;
    const rows = yield* readAcceptedCreators(
      tx,
      tables,
      customerRowId,
      assignments.map((row) => row.id),
    ).pipe(Effect.mapError(invalidObservation));
    for (const assignment of assignments) {
      const creators = acceptedCreators(rows, assignment.id);
      if (creators.length > 1) return yield* Effect.fail(invalidObservation());
      const linked = creators.filter(
        (row) => row.planVersionId === assignment.planVersionId && row.subscriptionId !== null,
      );
      if (linked.length === 0) continue;
      // The creator is the sole observation owner. Resume receipts retain only
      // their outcome; they cannot override or replicate current provider facts.
      result.set(assignment.id, yield* observation(linked[0]!));
    }
    return result;
  }, Effect.mapError(billingOperationError));
}
