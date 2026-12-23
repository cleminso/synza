/* Read confirmed assignments and scheduled terms for Customer summaries. */
import { Data, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { ProviderFailure } from "#api/failure.ts";
import type { app, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";

export interface SubscriptionSummary {
  readonly planId: string;
  readonly phase: "assigned" | "scheduled";
  readonly billingStatus: string | null;
  readonly scheduledFor: Date | null;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly interval: "month" | "year" | null;
  readonly intervalCount: number | null;
  readonly cancellationScheduledFor: Date | null;
}

// @lat: [[customer#Customer summaries]]
export function currentSelections(
  tables: Pick<typeof app, "synza_subscription" | "synza_plan_version">,
) {
  return tables.synza_subscription
    .where({ phase: { in: ["accepted", "scheduled"] }, endedAt: null })
    .include({ planVersion: tables.synza_plan_version.select("planId") });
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
  rows: readonly (SynzaSubscription & { planVersion: { planId: string } | null })[],
  tx: JazzTransaction,
  observations: Observations,
) {
  const paid = rows
    .filter((row) => row.phase === "accepted" && row.billingInterval !== null)
    .map((row) => row.id);
  const billing = paid.length ? yield* observations(tx, paid) : undefined;
  const summaries = new Map<string, SubscriptionSummary[]>();
  for (const row of rows) {
    const assigned = row.phase === "accepted";
    if (!row.planVersion || (assigned ? !row.activatedAt || !row.eligibility : !row.boundaryAt))
      return yield* new InvalidSubscription({ subscriptionId: row.id });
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
    const group = summaries.get(row.customerId);
    if (group) group.push(summary);
    else summaries.set(row.customerId, [summary]);
  }
  return summaries;
});

class InvalidSubscription extends Data.TaggedError("InvalidSubscription")<{
  subscriptionId: string;
}> {}
