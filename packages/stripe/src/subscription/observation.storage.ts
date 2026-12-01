import { Effect } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import {
  readAppliedTerms,
  readObservedPeriod,
  stripeSeconds,
  type AppliedTerms,
  type ItemPeriod,
  type AppliedColumns,
  type PeriodColumns,
} from "./subscriptionFacts.ts";

type ObservationRow = AppliedColumns &
  PeriodColumns & {
    readonly id: string;
    readonly customerId: string;
    readonly outcome: string;
    readonly resultAssignmentId: string | null;
    readonly planVersionId: string;
    readonly subscriptionId: string | null;
    readonly cancelAtPeriodEnd: boolean | null;
    readonly status: Stripe.Subscription.Status | null;
  };
type ObservationValues = {
  readonly status?: Stripe.Subscription.Status | undefined;
  readonly cancelAtPeriodEnd?: boolean | undefined;
  readonly appliedTerms?: AppliedTerms | undefined;
  readonly itemPeriods?: readonly ItemPeriod[] | undefined;
  readonly subscriptionScheduleId?: string | null | undefined;
  readonly syncedAt?: Date | undefined;
  readonly updatedAt: Date;
};
export type SubscriptionObservationTables = {
  // This capability writes typed patches, not complete operation inserts.
  readonly synza_stripe_subscription: TableProxy<ObservationRow, unknown> & {
    where(filter: { customerId: string }): QueryBuilder<ObservationRow>;
  };
};
type AssignmentIdentity = {
  readonly customerId: string;
  readonly assignmentId: string;
  readonly planVersionId: string;
  readonly subscriptionId: string;
};
const invalidObservation = () =>
  new SynzaError({ code: "OUTCOME_UNKNOWN", message: "Exact assignment observations conflict." });
const changedObservation = () =>
  new SynzaError({ code: "CONFLICT", message: "Subscription observation preparation changed." });

// @lat: [[billingReads#Customer summaries]]
// Membership and the owned facts fence provider reads. Processing/default timestamps
// cannot order these observations, and source-only links are not result aliases.
export const readAssignmentObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionObservationTables,
  identity: AssignmentIdentity,
) {
  const rows = yield* tx.all(
    tables.synza_stripe_subscription.where({ customerId: identity.customerId }),
  );
  const aliases = rows.filter(
    (row) => row.outcome === "accepted" && row.resultAssignmentId === identity.assignmentId,
  );
  if (
    aliases.some(
      (row) =>
        row.planVersionId !== identity.planVersionId ||
        (row.subscriptionId !== null && row.subscriptionId !== identity.subscriptionId),
    )
  )
    return yield* Effect.fail(invalidObservation());
  const facts = yield* Effect.forEach(
    aliases.filter((row) => row.subscriptionId === identity.subscriptionId),
    Effect.fnUntraced(function* (row) {
      const { applied, period } = yield* Effect.try({
        try: () => ({ applied: readAppliedTerms(row), period: readObservedPeriod(row) }),
        catch: invalidObservation,
      });
      return {
        id: row.id,
        status: row.status,
        cancelAtPeriodEnd: row.cancelAtPeriodEnd,
        applied,
        period,
      };
    }),
  );
  return {
    identity,
    facts,
  };
});

type AssignmentObservation = Effect.Success<ReturnType<typeof readAssignmentObservation>>;

export const checkAssignmentObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionObservationTables,
  prepared: AssignmentObservation,
) {
  const current = yield* readAssignmentObservation(tx, tables, prepared.identity);
  if (
    current.facts.length !== prepared.facts.length ||
    current.facts.some((fact) => {
      const prior = prepared.facts.find((value) => value.id === fact.id);
      return (
        !prior ||
        prior.status !== fact.status ||
        prior.cancelAtPeriodEnd !== fact.cancelAtPeriodEnd ||
        !sameApplied(prior.applied, fact.applied) ||
        !samePeriod(prior.period, fact.period)
      );
    })
  )
    return yield* Effect.fail(changedObservation());
});

function uniqueFact<A>(
  values: readonly (A | null)[],
  same: (left: A, right: A) => boolean = Object.is,
): A | undefined {
  const known = values.filter((value) => value !== null);
  if (known.some((value) => !same(value, known[0]!))) throw invalidObservation();
  return known[0];
}
function sameApplied(left: AppliedTerms | null, right: AppliedTerms | null) {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.subscriptionItemId === right.subscriptionItemId &&
      left.priceId === right.priceId)
  );
}
type Period = NonNullable<ReturnType<typeof readObservedPeriod>>;
function samePeriod(left: Period | null, right: Period | null) {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.periodStartAt.getTime() === right.periodStartAt.getTime() &&
      left.periodEndAt.getTime() === right.periodEndAt.getTime())
  );
}

// The caller checks preparation before changing result linkage, then propagates
// after linkage so a newly accepted resume inherits facts omitted by its response.
export const acceptAssignmentObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionObservationTables,
  identity: AssignmentIdentity,
  patch: ObservationValues,
) {
  const current = yield* readAssignmentObservation(tx, tables, identity);
  const values = yield* Effect.try({
    try: () => {
      const appliedTerms = uniqueFact(
        [...current.facts.map((fact) => fact.applied), patch.appliedTerms ?? null],
        sameApplied,
      );
      if (appliedTerms && (!appliedTerms.subscriptionItemId || !appliedTerms.priceId))
        throw invalidObservation();
      const matching = patch.itemPeriods?.filter(
        (item) => item.subscriptionItemId === appliedTerms?.subscriptionItemId,
      );
      if (matching && matching.length !== 1) throw invalidObservation();
      const period =
        patch.itemPeriods === undefined
          ? uniqueFact(
              current.facts.map((fact) => fact.period),
              samePeriod,
            )
          : matching?.[0] && {
              periodStartAt: new Date(matching[0].periodStartAt),
              periodEndAt: new Date(matching[0].periodEndAt),
            };
      if (patch.itemPeriods && (!appliedTerms || !period)) throw invalidObservation();
      if (period && stripeSeconds(period.periodStartAt) >= stripeSeconds(period.periodEndAt))
        throw invalidObservation();
      return {
        status: patch.status ?? uniqueFact(current.facts.map((fact) => fact.status)),
        cancelAtPeriodEnd:
          patch.cancelAtPeriodEnd ??
          uniqueFact(current.facts.map((fact) => fact.cancelAtPeriodEnd)),
        ...(appliedTerms
          ? {
              appliedSubscriptionItemId: appliedTerms.subscriptionItemId,
              appliedPriceId: appliedTerms.priceId,
            }
          : {}),
        ...(period
          ? {
              currentPeriodStartAt: period.periodStartAt,
              currentPeriodEndAt: period.periodEndAt,
            }
          : {}),
        ...(patch.syncedAt ? { syncedAt: patch.syncedAt } : {}),
        ...(patch.subscriptionScheduleId !== undefined
          ? { subscriptionScheduleId: patch.subscriptionScheduleId }
          : {}),
        updatedAt: patch.updatedAt,
      };
    },
    catch: invalidObservation,
  });
  for (const fact of current.facts)
    yield* tx.update(tables.synza_stripe_subscription, fact.id, values);
});
