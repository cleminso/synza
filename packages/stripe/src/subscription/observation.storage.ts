import { Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import { readMappedAppliedTerms, type PurchaseTables } from "./purchase.storage.ts";
import {
  acceptedCreators,
  readPurchaseOperations,
  type PurchaseReaderTables,
} from "./purchaseReader.storage.ts";
import {
  readAppliedItem,
  readObservedPeriod,
  stripeSeconds,
  type AppliedTerms,
  type ItemPeriod,
} from "./subscriptionFacts.ts";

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
  const rows = yield* readPurchaseOperations(tx, tables, {
    resultAssignmentId: identity.assignmentId,
  });
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ id: identity.assignmentId }),
  );
  const assignment = assignments[0];
  if (
    assignments.length !== 1 ||
    !assignment ||
    assignment.customerId !== identity.customerId ||
    assignment.planVersionId !== identity.planVersionId
  )
    return yield* Effect.fail(invalidObservation());
  const provisional = assignment.effectiveAt === null && assignment.endedAt === null;
  if (provisional) {
    const versions = yield* tx.all(tables.synza_products.where({ id: identity.planVersionId }));
    if (versions.length !== 1 || versions[0]?.amountMinor == null)
      return yield* Effect.fail(invalidObservation());
  }
  const owners = [
    ...acceptedCreators(rows, identity.assignmentId),
    ...rows.filter(
      (row) =>
        provisional &&
        row.outcome === "scheduled" &&
        row.resultAssignmentId === identity.assignmentId &&
        row.sourceAssignmentId !== identity.assignmentId,
    ),
  ];
  const owner = owners[0];
  if (
    owners.length !== 1 ||
    !owner ||
    owner.customerId !== identity.customerId ||
    owner.planVersionId !== identity.planVersionId ||
    (provisional
      ? owner.outcome !== "scheduled" ||
        owner.sourceAssignmentId !== assignment.sourceAssignmentId ||
        owner.sourceSubscriptionId !== identity.subscriptionId ||
        owner.subscriptionId !== null ||
        owner.observationRevision !== null ||
        owner.status !== null ||
        owner.cancelAtPeriodEnd !== null ||
        owner.appliedSubscriptionItemId !== null ||
        owner.currentPeriodStartAt !== null ||
        owner.currentPeriodEndAt !== null
      : owner.subscriptionId !== identity.subscriptionId)
  )
    return yield* Effect.fail(invalidObservation());
  const { applied, period } = yield* Effect.try({
    try: () => ({ applied: readAppliedItem(owner), period: readObservedPeriod(owner) }),
    catch: invalidObservation,
  });
  return {
    identity,
    fact: {
      provisional,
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
});

type AssignmentObservation = Effect.Success<ReturnType<typeof readAssignmentObservation>>;

export const checkAssignmentObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionObservationTables,
  prepared: AssignmentObservation,
) {
  const current = yield* readAssignmentObservation(tx, tables, prepared.identity).pipe(
    Effect.mapError(changedObservation),
  );
  if (
    current.fact.id !== prepared.fact.id ||
    current.fact.provisional !== prepared.fact.provisional ||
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
    return yield* Effect.fail(changedObservation());
});

// The caller checks preparation before changing result linkage. Omitted facts
// remain on the canonical creator; a resume receipt does not become an owner.
export const acceptAssignmentObservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: SubscriptionObservationTables & Pick<PurchaseTables, "synza_stripe_product">,
  identity: AssignmentIdentity,
  patch: ObservationValues,
) {
  const current = yield* readAssignmentObservation(tx, tables, identity);
  if (current.fact.provisional) return yield* Effect.fail(invalidObservation());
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
        observationRevision: crypto.randomUUID(),
      };
    },
    catch: invalidObservation,
  });
  yield* tx.update(tables.synza_stripe_subscription, current.fact.stripeId, values);
});
