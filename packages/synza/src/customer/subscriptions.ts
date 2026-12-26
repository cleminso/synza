/* Read confirmed assignments and scheduled terms for Customer summaries. */
import { Effect } from "effect";
import type { RowOf } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import type { ProviderFailure } from "#api/failure.ts";
import type { BillingInterval } from "#catalog/prices.ts";
import { InvalidSubscription, isConfirmedSelection } from "#subscription/terms.ts";
import type { currentSelections } from "#subscription/terms.ts";

export interface SubscriptionSummary {
  readonly planId: string;
  readonly phase: "assigned" | "scheduled";
  readonly billingStatus: string | null;
  readonly scheduledFor: Date | null;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly interval: BillingInterval | null;
  readonly intervalCount: number | null;
  readonly cancellationScheduledFor: Date | null;
}

export type Observations<E = ProviderFailure> = (
  tx: JazzTransaction,
  ids: string[],
) => Effect.Effect<
  ReadonlyMap<
    string,
    Pick<SubscriptionSummary, "billingStatus" | "currentPeriodStart" | "currentPeriodEnd">
  >,
  E
>;

export const subscriptionSummaries = Effect.fnUntraced(function* (
  rows: readonly RowOf<ReturnType<typeof currentSelections>>[],
  tx: JazzTransaction,
  observations: Observations,
) {
  const paid = rows
    .filter((row) => row.phase === "accepted" && row.billingInterval !== null)
    .map((row) => row.id);
  const billing = paid.length ? yield* observations(tx, paid) : undefined;
  const summaries = new Map<string, SubscriptionSummary[]>();
  for (const row of rows) {
    if (!isConfirmedSelection(row))
      return yield* new InvalidSubscription({ subscriptionId: row.id });
    const assigned = row.phase === "accepted";
    const summary: SubscriptionSummary = {
      planId: row.planVersion.planId,
      phase: assigned ? "assigned" : "scheduled",
      billingStatus: null,
      scheduledFor: assigned ? null : row.boundaryAt,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      ...billing?.get(row.id),
      interval: row.billingInterval,
      intervalCount: row.billingIntervalCount,
      cancellationScheduledFor: assigned ? row.accessEndsAt : null,
    };
    const group = summaries.get(row.synzaCustomerId);
    if (group) group.push(summary);
    else summaries.set(row.synzaCustomerId, [summary]);
  }
  return summaries;
});
