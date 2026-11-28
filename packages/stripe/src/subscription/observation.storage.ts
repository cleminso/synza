import { Effect, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";
import { SynzaError } from "synza/effect";
import {
  AppliedTermsSchema,
  ItemPeriodSchema,
  type AppliedTerms,
  type ItemPeriod,
} from "../jazz/stripe.payloads.ts";

type ObservationRow = {
  readonly id: string;
  readonly customerId: string;
  readonly outcome: string;
  readonly resultAssignmentId: string | null;
  readonly planVersionId: string;
  readonly subscriptionId: string | null;
  readonly cancelAtPeriodEnd: boolean | null;
  readonly appliedTerms: unknown;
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
const periodsSchema = Schema.Array(ItemPeriodSchema);
const storedObservationSchema = Schema.Struct({
  status: Schema.NullOr(
    Schema.Literals([
      "active",
      "canceled",
      "incomplete",
      "incomplete_expired",
      "past_due",
      "paused",
      "trialing",
      "unpaid",
    ]),
  ),
  itemPeriods: Schema.NullOr(periodsSchema),
});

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
      // Purchase query capabilities expose identity fields. Decode the stored
      // observation fields without widening every operation consumer's row type.
      const stored = yield* Schema.decodeUnknownEffect(storedObservationSchema)(row).pipe(
        Effect.mapError(invalidObservation),
      );
      const applied =
        row.appliedTerms === null
          ? null
          : yield* Schema.decodeUnknownEffect(AppliedTermsSchema)(row.appliedTerms).pipe(
              Effect.mapError(invalidObservation),
            );
      const periods = stored.itemPeriods ?? [];
      const matching = periods.filter(
        (item) => item.subscriptionItemId === applied?.subscriptionItemId,
      );
      if (
        matching.length > 1 ||
        matching.some(
          (period) =>
            !Number.isFinite(Date.parse(period.periodStartAt)) ||
            !Number.isFinite(Date.parse(period.periodEndAt)) ||
            Date.parse(period.periodStartAt) >= Date.parse(period.periodEndAt),
        )
      )
        return yield* Effect.fail(invalidObservation());
      return {
        id: row.id,
        status: stored.status,
        cancelAtPeriodEnd: row.cancelAtPeriodEnd,
        applied,
        period: matching[0] ?? null,
      };
    }),
  );
  return {
    identity,
    facts,
    snapshot: JSON.stringify({
      facts: [...facts].sort((left, right) => left.id.localeCompare(right.id)),
    }),
  };
});

type AssignmentObservation = Effect.Success<ReturnType<typeof readAssignmentObservation>>;

export const checkAssignmentObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionObservationTables,
  prepared: AssignmentObservation,
) {
  const current = yield* readAssignmentObservation(tx, tables, prepared.identity);
  if (current.snapshot !== prepared.snapshot) return yield* Effect.fail(changedObservation());
});

function uniqueFact<A>(values: readonly (A | null)[]): A | undefined {
  const known = values.filter((value) => value !== null);
  if (new Set(known.map((value) => JSON.stringify(value))).size > 1) throw invalidObservation();
  return known[0];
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
      const appliedTerms = uniqueFact([
        ...current.facts.map((fact) => fact.applied),
        patch.appliedTerms ?? null,
      ]);
      const period =
        patch.itemPeriods === undefined
          ? uniqueFact(current.facts.map((fact) => fact.period))
          : patch.itemPeriods?.find(
              (item) => item.subscriptionItemId === appliedTerms?.subscriptionItemId,
            );
      if (patch.itemPeriods && (!appliedTerms || !period)) throw invalidObservation();
      return {
        status: patch.status ?? uniqueFact(current.facts.map((fact) => fact.status)),
        cancelAtPeriodEnd:
          patch.cancelAtPeriodEnd ??
          uniqueFact(current.facts.map((fact) => fact.cancelAtPeriodEnd)),
        ...(appliedTerms ? { appliedTerms } : {}),
        ...(period ? { itemPeriods: [period] } : {}),
        ...(patch.syncedAt ? { syncedAt: patch.syncedAt } : {}),
        ...(patch.subscriptionScheduleId !== undefined
          ? { subscriptionScheduleId: patch.subscriptionScheduleId }
          : {}),
        updatedAt: patch.updatedAt,
      } satisfies ObservationValues;
    },
    catch: invalidObservation,
  });
  for (const fact of current.facts)
    yield* tx.update(tables.synza_stripe_subscription, fact.id, values);
});
