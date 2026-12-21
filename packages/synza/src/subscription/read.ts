/* Read commitments for command admission and confirmed selections for Customer summaries. */
import { Data, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { ProviderFailure } from "#api/failure.ts";
import type { app, SynzaPlanVersion, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";

export type Commitment = SynzaSubscription & {
  planVersion: Pick<SynzaPlanVersion, "id" | "planId" | "groupId" | "prices" | "priceCurrency">;
};

// @lat: [[subscription#New subscriptions#Plan selection]]
export function occupiesPlanOrGroup(
  { planVersion }: Commitment,
  planId: string,
  groupId: string | null,
) {
  return planVersion.planId === planId || (groupId !== null && planVersion.groupId === groupId);
}

// @lat: [[subscription#New subscriptions#Plan selection]]
export const readSubscriber = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  customerId: string,
) {
  const customer = yield* tx.one(
    tables.synza_customer.where({ customerId }).include({ subscriptions: commitments(tables) }),
  );
  if (Option.isNone(customer)) return { owner: undefined, selections: [] };
  const { subscriptions: selections, ...owner } = customer.value;
  if (!selections.every(hasPlanVersion))
    return yield* new InvalidCommitment({ customerId: owner.id });
  return { owner, selections };
});

export const readCommitments = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Pick<typeof app, "synza_subscription" | "synza_plan_version">,
  customerId: string,
  excludeAssignmentId: string,
) {
  const rows = yield* tx.all(
    commitments(tables).where({ customerId, id: { ne: excludeAssignmentId } }),
  );
  if (!rows.every(hasPlanVersion)) return yield* new InvalidCommitment({ customerId });
  return rows;
});

function commitments(tables: Pick<typeof app, "synza_subscription" | "synza_plan_version">) {
  return tables.synza_subscription
    .where({ endedAt: null, phase: { in: ["accepted", "scheduled", "pending"] } })
    .include({
      planVersion: tables.synza_plan_version.select("planId", "groupId", "prices", "priceCurrency"),
    });
}

function hasPlanVersion(
  row: SynzaSubscription & { planVersion: Commitment["planVersion"] | null },
): row is Commitment {
  return row.planVersion !== null;
}

export class InvalidCommitment extends Data.TaggedError("InvalidCommitment")<{
  customerId: string;
}> {}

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
