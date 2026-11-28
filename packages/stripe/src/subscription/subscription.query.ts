import { Effect, Schema } from "effect";
import type { QueryBuilder } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";
import { SynzaError } from "synza/effect";
import type {
  BillingReads,
  SubscriptionObservation,
} from "../../../synza/src/billing/billingRead.model.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";
import { AppliedTermsSchema, ItemPeriodSchema, type AppliedTerms } from "../jazz/stripe.payloads.ts";

type SubscriptionRow = {
  readonly planVersionId: string;
  readonly resultAssignmentId: string | null;
  readonly subscriptionId: string | null;
  readonly outcome: string;
  readonly status: string | null;
  readonly cancelAtPeriodEnd: boolean | null;
  readonly appliedTerms: unknown;
  readonly itemPeriods: unknown;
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

const ItemPeriodsReadSchema = Schema.Array(
  Schema.Struct({
    ...ItemPeriodSchema.fields,
    subscriptionItemId: Schema.NonEmptyString,
    periodStartAt: Schema.DateFromString,
    periodEndAt: Schema.DateFromString,
  }),
).check(
  Schema.makeFilter(
    (items) =>
      new Set(items.map((item) => item.subscriptionItemId)).size === items.length &&
      items.every((item) => item.periodStartAt.getTime() < item.periodEndAt.getTime()),
    { message: "Expected unique item identities and ordered valid periods" },
  ),
);

const observation = Effect.fnUntraced(function* (row: SubscriptionRow) {
  const applied =
    row.appliedTerms === null
      ? null
      : yield* Schema.decodeUnknownEffect(AppliedTermsSchema)(row.appliedTerms);
  const items =
    row.itemPeriods === null
      ? []
      : yield* Schema.decodeUnknownEffect(ItemPeriodsReadSchema)(row.itemPeriods);
  const item = items.find((period) => period.subscriptionItemId === applied?.subscriptionItemId);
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
        .map((value) => JSON.stringify(value.applied));
      if (new Set(identities).size > 1) return yield* Effect.fail(invalidObservation());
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
        new Set(
          periods.map(
            (value) =>
              `${value.currentPeriodStart!.toISOString()}/${value.currentPeriodEnd!.toISOString()}`,
          ),
        ).size > 1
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
