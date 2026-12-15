/* Summarize assigned and scheduled subscriptions with their billing status. */
import { Data, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { isPriceList } from "#catalog/declarations.ts";
import type { SynzaPlanVersion, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";

// @lat: [[customer#Customer summaries]]
export const subscriptionSummaries = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  rows: readonly Selection[],
  observations?: Observations<E>,
) {
  const current = rows.filter((row) => row.phase === "accepted" && row.endedAt === null);
  const future = rows.filter((row) => row.phase === "scheduled");
  const summaries: SubscriptionSummary[] = [];
  for (const row of [...current, ...future]) {
    const scheduled = row.phase === "scheduled";
    if (
      !row.planVersion ||
      !validCycle(row, row.planVersion) ||
      (scheduled
        ? !row.boundaryAt || !current.some((source) => source.id === row.sourceAssignmentId)
        : !row.activatedAt || !row.eligibility)
    ) {
      return yield* new InvalidSubscription({ subscriptionId: row.id });
    }
    const replacing = future.some(
      (target) => target.sourceAssignmentId === row.id && target.billingInterval !== null,
    );
    let observation: Observation = {
      billingStatus: null,
      currentPeriodStart: null,
      currentPeriodEnd: null,
    };
    if (!scheduled && row.billingInterval && observations) {
      observation = yield* observations(tx, row.customerId, row.id);
    }
    summaries.push({
      planId: row.planVersion.planId,
      phase: scheduled ? "scheduled" : "assigned",
      interval: row.billingInterval,
      intervalCount: row.billingIntervalCount,
      scheduledFor: scheduled ? row.boundaryAt : null,
      cancellationScheduledFor: scheduled || replacing ? null : row.accessEndsAt,
      billingStatus: observation.billingStatus,
      currentPeriodStart: observation.currentPeriodStart,
      currentPeriodEnd: observation.currentPeriodEnd,
    });
  }
  return summaries;
});

function validCycle(row: SynzaSubscription, { prices }: SynzaPlanVersion) {
  if (prices === null) return row.billingInterval === null && row.billingIntervalCount === null;
  return (
    isPriceList(prices) &&
    prices.some(
      (price) =>
        price.interval === row.billingInterval && price.intervalCount === row.billingIntervalCount,
    )
  );
}

interface Observation {
  readonly billingStatus: string | null;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
}

export interface SubscriptionSummary extends Observation {
  readonly planId: string;
  readonly phase: "assigned" | "scheduled";
  readonly interval: "month" | "year" | null;
  readonly intervalCount: number | null;
  readonly scheduledFor: Date | null;
  readonly cancellationScheduledFor: Date | null;
}

export type Observations<E> = (
  tx: JazzTransaction,
  customerId: string,
  assignmentId: string,
) => Effect.Effect<Observation, E>;

class InvalidSubscription extends Data.TaggedError("InvalidSubscription")<{
  subscriptionId: string;
}> {}

type Selection = SynzaSubscription & { readonly planVersion: SynzaPlanVersion | null };
