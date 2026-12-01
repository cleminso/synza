import { Effect } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import type { BillingReads, SubscriptionObservation } from "synza/billing";
import { billingOperationError, SynzaError } from "synza/error";

import {
  readAppliedTerms,
  readObservedPeriod,
  type AppliedTerms,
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

export type SubscriptionReadTables = {
  readonly synza_stripe_subscription: {
    where(filter: { customerId: string }): QueryBuilder<SubscriptionRow>;
  };
};

const invalidObservation = () =>
  new SynzaError({
    code: "INTERNAL_ERROR",
    message: "Stored subscription observations are ambiguous or invalid.",
  });

const observation = Effect.fnUntraced(function* (row: SubscriptionRow) {
  const { applied, item } = yield* Effect.try({
    try: () => ({ applied: readAppliedTerms(row), item: readObservedPeriod(row) }),
    catch: invalidObservation,
  });
  return {
    applied,
    billingStatus: row.status,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    currentPeriodStart: item?.periodStartAt ?? null,
    currentPeriodEnd: item?.periodEndAt ?? null,
  } satisfies SubscriptionObservation & { readonly applied: AppliedTerms | null };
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
    const rows = yield* tx.all(
      tables.synza_stripe_subscription.where({ customerId: customerRowId }),
    );
    for (const assignment of assignments) {
      const linked = rows.filter(
        (row) =>
          row.outcome === "accepted" &&
          row.resultAssignmentId === assignment.id &&
          row.planVersionId === assignment.planVersionId &&
          row.subscriptionId !== null,
      );
      if (linked.length === 0) continue;
      if (new Set(linked.map((row) => row.subscriptionId)).size > 1)
        return yield* Effect.fail(invalidObservation());
      const observations = yield* Effect.forEach(linked, observation);
      const identities = observations
        .filter((value) => value.applied !== null)
        .map((value) => value.applied!);
      if (
        identities.some(
          (value) =>
            value.subscriptionItemId !== identities[0]!.subscriptionItemId ||
            value.priceId !== identities[0]!.priceId,
        )
      )
        return yield* Effect.fail(invalidObservation());
      // Resume aliases may omit status or periods. Missing facts do not clear
      // observations. Conflicts cannot be ordered by request-processing updatedAt.
      const statuses = new Set(
        observations.map((value) => value.billingStatus).filter((value) => value !== null),
      );
      const cancellations = new Set(
        observations.map((value) => value.cancelAtPeriodEnd).filter((value) => value !== null),
      );
      const periods = observations.filter((value) => value.currentPeriodStart !== null);
      if (
        statuses.size > 1 ||
        cancellations.size > 1 ||
        periods.some(
          (value) =>
            value.currentPeriodStart!.getTime() !== periods[0]!.currentPeriodStart!.getTime() ||
            value.currentPeriodEnd!.getTime() !== periods[0]!.currentPeriodEnd!.getTime(),
        )
      )
        return yield* Effect.fail(invalidObservation());
      result.set(assignment.id, {
        billingStatus: statuses.values().next().value ?? null,
        cancelAtPeriodEnd: cancellations.values().next().value ?? null,
        currentPeriodStart: periods[0]?.currentPeriodStart ?? null,
        currentPeriodEnd: periods[0]?.currentPeriodEnd ?? null,
      });
    }
    return result;
  }, Effect.mapError(billingOperationError));
}
