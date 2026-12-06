import { Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import type { SynzaSubscription } from "#jazz/managed-app/jazz.generated.ts";
import {
  acceptedCreators,
  readPurchaseOwnership,
  type PurchaseReaderTables,
  type PurchaseOwnership,
} from "#subscriptions/purchase.ts";
import {
  readAppliedItem,
  readObservedPeriod,
  stripeSeconds,
  type AppliedTerms,
  type ItemPeriod,
} from "#subscriptions/purchase.ts";
import { readMappedAppliedTerms, type PurchaseTables } from "#subscriptions/purchase.ts";

type ObservationValues = {
  readonly status?: Stripe.Subscription.Status | undefined;
  readonly cancelAtPeriodEnd?: boolean | undefined;
  readonly appliedTerms?: AppliedTerms | undefined;
  readonly itemPeriods?: readonly ItemPeriod[] | undefined;
  readonly subscriptionScheduleId?: string | null | undefined;
};
export type SubscriptionObservationTables = PurchaseReaderTables;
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
// The assignment creator owns current provider facts. Resume receipts never
// replicate observations. Every accepted observation advances its revision.
export const readAssignmentObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionObservationTables,
  identity: AssignmentIdentity,
) {
  const rows = yield* readPurchaseOwnership(tx, tables, {
    resultAssignmentId: identity.assignmentId,
  });
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ id: identity.assignmentId }),
  );
  const assignment = assignments[0];
  return yield* Effect.try({
    try: () =>
      resolveAssignmentObservation(identity, {
        assignment: assignments.length === 1 ? assignment : undefined,
        owners: rows,
      }),
    catch: invalidObservation,
  });
});

// @lat: [[billingReads#Customer summaries]]
// Reconciliation resolves the same owner from its already loaded stage facts.
export function resolveAssignmentObservation(
  identity: AssignmentIdentity,
  facts: {
    readonly assignment: SynzaSubscription | undefined;
    readonly owners: readonly Omit<PurchaseOwnership, "sourceSubscriptionId">[];
  },
) {
  const { assignment, owners: rows } = facts;
  if (
    !assignment ||
    assignment.effectiveAt === null ||
    assignment.customerId !== identity.customerId ||
    assignment.planVersionId !== identity.planVersionId
  )
    throw invalidObservation();
  const owners = acceptedCreators(rows, identity.assignmentId);
  const owner = owners[0];
  if (
    owners.length !== 1 ||
    !owner ||
    owner.customerId !== identity.customerId ||
    owner.planVersionId !== identity.planVersionId ||
    owner.subscriptionId !== identity.subscriptionId
  )
    throw invalidObservation();
  const applied = readAppliedItem(owner);
  const period = readObservedPeriod(owner);
  return {
    identity,
    fact: {
      effectiveAt: assignment.effectiveAt,
      endedAt: assignment.endedAt,
      outcome: owner.outcome,
      sourceAssignmentId: owner.sourceAssignmentId,
      resultAssignmentId: owner.resultAssignmentId,
      subscriptionId: owner.subscriptionId,
      originalScheduleId: owner.originalScheduleId,
      id: owner.id,
      stripeId: owner.stripeId,
      accountId: owner.accountId,
      livemode: owner.livemode,
      observationRevision: owner.observationRevision,
      status: owner.status,
      cancelAtPeriodEnd: owner.cancelAtPeriodEnd,
      applied,
      period,
    },
  };
}

type AssignmentObservation = Effect.Success<ReturnType<typeof readAssignmentObservation>>;

export const checkAssignmentObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionObservationTables,
  prepared: AssignmentObservation,
) {
  const current = yield* readAssignmentObservation(tx, tables, prepared.identity).pipe(
    Effect.mapError(changedObservation),
  );
  yield* Effect.try({
    try: () => assertAssignmentObservation(prepared, current),
    catch: changedObservation,
  });
});

export function assertAssignmentObservation(
  prepared: AssignmentObservation,
  current: AssignmentObservation,
): void {
  if (
    current.fact.id !== prepared.fact.id ||
    current.fact.effectiveAt?.getTime() !== prepared.fact.effectiveAt?.getTime() ||
    current.fact.endedAt?.getTime() !== prepared.fact.endedAt?.getTime() ||
    current.fact.outcome !== prepared.fact.outcome ||
    current.fact.sourceAssignmentId !== prepared.fact.sourceAssignmentId ||
    current.fact.resultAssignmentId !== prepared.fact.resultAssignmentId ||
    current.fact.subscriptionId !== prepared.fact.subscriptionId ||
    current.fact.originalScheduleId !== prepared.fact.originalScheduleId ||
    current.fact.stripeId !== prepared.fact.stripeId ||
    current.fact.accountId !== prepared.fact.accountId ||
    current.fact.livemode !== prepared.fact.livemode ||
    current.fact.observationRevision !== prepared.fact.observationRevision ||
    current.fact.applied?.subscriptionItemId !== prepared.fact.applied?.subscriptionItemId
  )
    throw changedObservation();
}

// The caller checks preparation before changing result linkage. Omitted facts
// remain on the canonical creator; a resume receipt does not become an owner.
export const acceptAssignmentObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionObservationTables & Pick<PurchaseTables, "synza_stripe_product">,
  identity: AssignmentIdentity,
  patch: ObservationValues,
) {
  const current = yield* readAssignmentObservation(tx, tables, identity);
  if (patch.appliedTerms) {
    const expected = yield* readMappedAppliedTerms(tx, tables, {
      ...identity,
      appliedSubscriptionItemId: patch.appliedTerms.subscriptionItemId,
      accountId: current.fact.accountId,
      livemode: current.fact.livemode,
    }).pipe(Effect.mapError(invalidObservation));
    if (patch.appliedTerms.priceId !== expected.applied.priceId)
      return yield* Effect.fail(invalidObservation());
  }
  yield* writeAssignmentObservation(tx, tables, current, patch);
});

// The caller has resolved and fenced this owner in the current transaction.
// Do not reload ownership after core lifecycle writes change assignment state.
export const writeAssignmentObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionObservationTables,
  current: AssignmentObservation,
  patch: ObservationValues,
) {
  const values = yield* Effect.try({
    try: () => {
      const prior = current.fact;
      if (
        patch.appliedTerms &&
        prior.applied &&
        patch.appliedTerms.subscriptionItemId !== prior.applied.subscriptionItemId
      )
        throw invalidObservation();
      const appliedTerms = patch.appliedTerms ?? prior.applied;
      const matching = patch.itemPeriods?.filter(
        (item) => item.subscriptionItemId === appliedTerms?.subscriptionItemId,
      );
      if (matching && matching.length !== 1) throw invalidObservation();
      const period =
        patch.itemPeriods === undefined
          ? prior.period
          : matching?.[0] && {
              periodStartAt: new Date(matching[0].periodStartAt),
              periodEndAt: new Date(matching[0].periodEndAt),
            };
      if (patch.itemPeriods && (!appliedTerms || !period)) throw invalidObservation();
      if (period && stripeSeconds(period.periodStartAt) >= stripeSeconds(period.periodEndAt))
        throw invalidObservation();
      return {
        ...(patch.status !== undefined
          ? {
              status: Schema.decodeUnknownSync(
                Schema.Literals([
                  "incomplete",
                  "incomplete_expired",
                  "trialing",
                  "active",
                  "past_due",
                  "canceled",
                  "unpaid",
                  "paused",
                ]),
              )(patch.status),
            }
          : {}),
        cancelAtPeriodEnd: patch.cancelAtPeriodEnd ?? prior.cancelAtPeriodEnd,
        ...(appliedTerms
          ? {
              appliedSubscriptionItemId: appliedTerms.subscriptionItemId,
            }
          : {}),
        ...(period
          ? {
              currentPeriodStartAt: period.periodStartAt,
              currentPeriodEndAt: period.periodEndAt,
            }
          : {}),
        ...(patch.subscriptionScheduleId !== undefined
          ? { subscriptionScheduleId: patch.subscriptionScheduleId }
          : {}),
        observationRevision: crypto.randomUUID(), // TODO: Evaluate if this UUID trully necessary or can be derivated
      };
    },
    catch: invalidObservation,
  });
  yield* tx.update(tables.synza_stripe_subscription, current.fact.stripeId, values);
});
