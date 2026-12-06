import { DateTime, Effect, Equal, Option, Predicate } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  assignmentCoverageChangeAt,
  type SubscribeResult,
  notifySubscriptionChange,
  type SubscriptionCallbacks,
  completeAssignmentLifecycle,
  type PurchaseVersion,
} from "synza/subscription";

import type { PriceTerms } from "#catalog/terms.ts";
import {
  acceptAcquiredInvoiceObservation,
  prepareInvoiceObservation,
  retryInvoiceObservation,
} from "#invoices/observations.ts";
import { readInvoiceRevision } from "#invoices/projection.ts";
import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { completeListEffect, resourceId } from "#provider/resources.ts";
import { stripeDestination } from "#provider/scope.ts";
import {
  readCurrentSubscriptionItem,
  readSubscriptionObservation,
  readPriceTaxTreatment,
} from "#subscriptions/appliedTerms.ts";
import type { PurchaseExecutionConfig } from "#subscriptions/execute.ts";
import type { PaidPurchaseExecutionTables as PaidPurchaseTables } from "#subscriptions/execute.ts";
import {
  resolveAssignmentObservation,
  writeAssignmentObservation,
} from "#subscriptions/observations.ts";
import { acceptedCreators, type PurchaseOwnership } from "#subscriptions/purchase.ts";
import { operationMetadataKey, versionMetadataKey } from "#subscriptions/purchase.ts";
import { readAppliedItem, readPreparedSource } from "#subscriptions/purchase.ts";
import { occupiedPlanVersions } from "#subscriptions/purchase.ts";
import { makePurchaseFacts } from "#subscriptions/purchase.ts";
import { incompletePurchaseEvidenceError, readPurchaseRequest } from "#subscriptions/purchase.ts";
import {
  readSettlementInvoice,
  verifySubscriptionEvidence,
  type VerifiedSubscriptionEvidence,
} from "#subscriptions/settlement.ts";
import { prepareInitialPurchase, readCheckoutOwnership } from "#subscriptions/startPaid.ts";
import { webhookCompletionError, type WebhookProcessingFailure } from "#webhooks/inbox.ts";
import { acceptWebhookClaim, type WebhookTables } from "#webhooks/inbox.ts";
import type { WebhookProcessingInput } from "#webhooks/input.ts";

import {
  readIncomingPurchase as readReconciliationRows,
  readAssignmentEvidenceFacts as readReconciliationFacts,
  subscriptionObservationFence,
} from "./purchase.ts";
import { makeSubscriptionRead, type SubscriptionReadTables } from "./read.ts";
import { prepareScheduledActivation } from "./reconcileSchedule.ts";

type ReconciliationInput =
  | {
      readonly kind: "coverage";
      /** Original invoice operation, not the newest operation on the remote Subscription. */
      readonly operationId: string;
      readonly invoiceId: string;
    }
  | { readonly kind: "lifecycle"; readonly operationId: string };

type ReconciliationResult = {
  readonly changed: boolean;
  readonly result: SubscribeResult;
};
type AssignmentLifecycleEvidence = Parameters<
  typeof completeAssignmentLifecycle<SynzaError>
>[3]["evidence"];

type ReconciliationIdentity = {
  readonly subscriptionId: string;
  readonly stripeCustomerId: string;
  readonly planVersionId: string;
  readonly accountId: string;
  readonly livemode: boolean;
  readonly type?: string | undefined;
  readonly metadataRequestId?: string | null | undefined;
  readonly requestKey?: string | null | undefined;
};

const unknownEvidence = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish supported subscription reconciliation evidence.",
  });
const conflict = () =>
  new SynzaError({
    code: "CONFLICT",
    message: "The original subscription reconciliation is no longer eligible.",
  });
const acceptedResult = {
  status: "accepted",
  paymentUrl: null,
  requiredAction: null,
} satisfies SubscribeResult;

// Initial creation has no mutable action. Its captured selection distinguishes
// it from upgrades, schedules, and resume; provider evidence selects the route.
const isInitialActivation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operation: PurchaseOwnership,
  target: PurchaseVersion,
) {
  if (
    target.amountMinor === null ||
    operation.outcome !== "unresolved" ||
    operation.replacementTiming !== null ||
    operation.upgradeInvoiceId !== null ||
    operation.preparedSourceInvoiceId !== null
  )
    return false;
  if (!operation.sourceSubscriptionId) return true;
  const sources = yield* tx.all(
    tables.synza_subscriptions.where({ id: operation.sourceAssignmentId! }),
  );
  if (sources.length !== 1 || !sources[0]) return yield* Effect.fail(unknownEvidence());
  const versions = yield* tx.all(tables.synza_products.where({ id: sources[0].planVersionId }));
  if (versions.length !== 1 || !versions[0]) return yield* Effect.fail(unknownEvidence());
  return versions[0].planId !== target.planId && versions[0].currency !== target.currency;
});

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw unknownEvidence();
}

function readStripe<A>(read: () => Promise<A>) {
  return Effect.tryPromise({ try: read, catch: unknownEvidence });
}

type ReconciliationFacts = Effect.Success<ReturnType<typeof readReconciliationFacts>>;

// @lat: [[subscriptions#Conflicting and future changes]]
// Pending updates can leave target metadata on a Subscription that still bills
// the source. A cross-currency cancellation also carries replacement metadata.
// Follow exact retained request and assignment ownership, never the newest operation.
const resolveSourceObservationOwner = Effect.fnUntraced(function* (
  facts: ReconciliationFacts,
  requested: ReconciliationInput,
  expected?: ReconciliationIdentity,
) {
  const { original: observed, action: request, assignments, versions } = facts;
  const source = assignments.find((row) => row.id === observed.sourceAssignmentId);
  const sourceVersion = versions.find((row) => row.id === source?.planVersionId);
  const sourceOwners = acceptedCreators(facts.sourceOwners, source?.id ?? "");
  const owner = sourceOwners[0];
  // A resume receipt retains metadata identity, not the creating owner's terms.
  // Keep that identity for provider proof and revalidate both owners at acceptance.
  if (
    observed.outcome === "accepted" &&
    observed.sourceAssignmentId === observed.resultAssignmentId
  ) {
    if (!source || source.customerId !== observed.customerId)
      return yield* Effect.fail(unknownEvidence());
    if (
      !owner ||
      sourceOwners.length !== 1 ||
      owner.subscriptionId !== observed.sourceSubscriptionId ||
      owner.planVersionId !== observed.planVersionId ||
      owner.planVersionId !== source.planVersionId ||
      !sourceVersion ||
      sourceVersion.amountMinor === null ||
      (expected &&
        (expected.subscriptionId !== observed.sourceSubscriptionId ||
          expected.planVersionId !== observed.planVersionId ||
          expected.accountId !== observed.accountId ||
          expected.livemode !== observed.livemode))
    )
      return yield* Effect.fail(unknownEvidence());
    yield* Effect.try({ try: () => readPurchaseRequest(owner), catch: unknownEvidence });
    return {
      owner,
      boundary: undefined,
      crossCurrency: false as const,
    };
  }
  const observesReplacementSource =
    requested.kind === "lifecycle" &&
    expected?.subscriptionId === observed.sourceSubscriptionId &&
    observed.subscriptionId !== null &&
    observed.subscriptionId !== observed.sourceSubscriptionId;
  if (observed.outcome === "accepted" && !observesReplacementSource) return undefined;
  if (
    requested.kind === "lifecycle" &&
    (!observed.sourceAssignmentId || !observed.sourceSubscriptionId)
  )
    return undefined;
  if (
    (observed.outcome !== "unresolved" &&
      observed.outcome !== "closedWithoutActivation" &&
      !(observed.outcome === "accepted" && observesReplacementSource)) ||
    !observed.sourceAssignmentId ||
    !observed.sourceSubscriptionId
  )
    return yield* Effect.fail(unknownEvidence());
  const target = versions.find((row) => row.id === observed.planVersionId);
  const crossCurrency =
    requested.kind === "lifecycle" &&
    sourceVersion?.currency !== target?.currency &&
    sourceVersion?.planId !== target?.planId;
  if (
    !source ||
    !sourceVersion ||
    !target ||
    sourceVersion.amountMinor === null ||
    target.amountMinor === null ||
    (!crossCurrency && target.amountMinor <= sourceVersion.amountMinor) ||
    !sourceVersion.groupId ||
    sourceVersion.groupId !== target.groupId ||
    (!crossCurrency && sourceVersion.currency !== target.currency) ||
    (expected &&
      (expected.subscriptionId !== observed.sourceSubscriptionId ||
        expected.planVersionId !== target.id))
  )
    return yield* Effect.fail(unknownEvidence());
  const upgrade = request?.step === "upgrade" ? request : undefined;
  if (
    sourceOwners.length !== 1 ||
    !owner ||
    owner.subscriptionId !== observed.sourceSubscriptionId ||
    owner.planVersionId !== source.planVersionId
  )
    return yield* Effect.fail(unknownEvidence());
  const context = yield* Effect.try({
    try: () => readPreparedSource(observed, true),
    catch: incompletePurchaseEvidenceError,
  });
  const mutation =
    request &&
    (crossCurrency
      ? ["cancelAtPeriodEnd"]
      : ["upgrade", "clearCancellation", "configureCardCollection"]
    ).includes(request.step ?? "");
  const completed =
    observed.outcome === "accepted" || observed.outcome === "closedWithoutActivation";
  if (completed) {
    if (
      (crossCurrency ? !observed.sourceCancellationConfirmed : !observed.upgradeInvoiceId) ||
      !observed.accountId ||
      (expected &&
        (observed.accountId !== expected.accountId || observed.livemode !== expected.livemode))
    )
      return yield* Effect.fail(unknownEvidence());
  } else if (request && !mutation && !(crossCurrency && observed.sourceCancellationConfirmed))
    return yield* Effect.fail(unknownEvidence());
  if (!completed && mutation && request) {
    const step = request.step;
    // A verified label on unresolved business work does not replace original
    // execution evidence or authorize a current-state-only observation.
    if (
      step === "cancelAtPeriodEnd" &&
      request.observedResourceId !== undefined &&
      request.observedResourceId !== observed.sourceSubscriptionId
    )
      return yield* Effect.fail(unknownEvidence());
    if (
      !request.firstAttemptAt ||
      request.targetResourceId !== observed.sourceSubscriptionId ||
      (expected &&
        (request.accountId !== expected.accountId || request.livemode !== expected.livemode))
    )
      return yield* Effect.fail(unknownEvidence());
  }
  if (
    upgrade &&
    !completed &&
    (!context.invoiceId ||
      observed.pendingKind !== "upgrade" ||
      Math.floor(upgrade.firstAttemptAt.getTime() / 1000) < context.periodStartsAt ||
      Math.floor(upgrade.firstAttemptAt.getTime() / 1000) >= context.boundary)
  )
    return yield* Effect.fail(unknownEvidence());
  yield* Effect.try({ try: () => readPurchaseRequest(owner), catch: unknownEvidence });
  return { owner, boundary: context.boundary, crossCurrency };
});

const readReconciliation = Effect.fnUntraced(function* (
  facts: ReconciliationFacts,
  operation: PurchaseOwnership,
  expected?: ReconciliationIdentity,
) {
  const { original, customer, assignments, versions, association, mappings } = facts;
  const assignment = assignments.find((row) => row.id === operation.resultAssignmentId);
  const target = versions.find((row) => row.id === operation.planVersionId);
  const subscriptionId = operation.subscriptionId;
  const sourceMappings = mappings.filter((row) => row.planVersionId === target?.id);
  const sourceMapping = sourceMappings[0];
  if (
    !target ||
    !assignment ||
    !subscriptionId ||
    !association?.stripeCustomerId ||
    sourceMappings.length !== 1 ||
    !sourceMapping?.publicationScope ||
    (expected &&
      (subscriptionId !== expected.subscriptionId ||
        association.stripeCustomerId !== expected.stripeCustomerId ||
        sourceMapping.publicationScope !== `${expected.accountId}:${expected.livemode}` ||
        (operation.id === original.id && target.id !== expected.planVersionId)))
  )
    return yield* Effect.fail(unknownEvidence());
  if (operation.outcome !== "accepted") return yield* Effect.fail(conflict());
  if (
    customer.removalId !== null ||
    assignment.planVersionId !== operation.planVersionId ||
    target.amountMinor === null
  )
    return yield* Effect.fail(conflict());
  if (
    !association?.stripeCustomerId ||
    sourceMappings.length !== 1 ||
    !sourceMapping?.mappingVerifiedAt ||
    !sourceMapping.publicationScope ||
    !sourceMapping.stripePriceId ||
    !sourceMapping.stripeProductId ||
    !target.currency ||
    !target.billingInterval ||
    !target.taxTreatment
  )
    return yield* Effect.fail(unknownEvidence());
  // Core acceptance owns competing purchases and successor eligibility.
  // This capture binds the provider item and retained source cutoff only.
  if (sourceMapping.publicationScope !== `${operation.accountId}:${operation.livemode}`)
    return yield* Effect.fail(unknownEvidence());
  const sourceItem = yield* Effect.try({
    try: () => readAppliedItem(operation, true),
    catch: unknownEvidence,
  });
  const sourceTerms = { ...sourceItem, priceId: sourceMapping.stripePriceId };
  const sourcePriceTerms: PriceTerms = {
    productId: sourceMapping.stripeProductId,
    amountMinor: target.amountMinor,
    currency: target.currency,
    interval: target.billingInterval,
    taxTreatment: target.taxTreatment,
  };
  return {
    operation,
    original,
    assignment,
    target,
    sourceTerms,
    sourcePriceTerms,
    subscriptionId,
    stripeCustomerId: association.stripeCustomerId,
    scope: sourceMapping.publicationScope,
  };
});

const captureReconciliation = Effect.fnUntraced(function* (
  facts: ReconciliationFacts,
  requested: ReconciliationInput,
  expected?: ReconciliationIdentity,
) {
  const sourceBinding = yield* resolveSourceObservationOwner(facts, requested, expected);
  const operation = sourceBinding?.owner ?? facts.original;
  const input: ReconciliationInput = { ...requested, operationId: operation.id };
  const captured = yield* readReconciliation(facts, operation, expected);
  const assignment = captured.assignment;
  const observation =
    input.kind === "coverage"
      ? undefined
      : yield* Effect.try({
          try: () =>
            resolveAssignmentObservation(
              {
                customerId: operation.customerId,
                assignmentId: assignment.id,
                planVersionId: assignment.planVersionId,
                subscriptionId: captured.subscriptionId,
              },
              {
                assignment,
                owners: [facts.original, ...facts.sourceOwners],
              },
            ),
          catch: unknownEvidence,
        });
  return {
    ...captured,
    input,
    observation,
    boundary: sourceBinding?.boundary,
    crossCurrencySource: sourceBinding?.crossCurrency ?? false,
  };
});

// @lat: [[reconcileSubscription#Main sequence]]
// Bind local ownership before any provider observation. The deferred preparation
// returns a database-only decision for combined notification acceptance.
const prepareExistingAssignmentReconciliation = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  requested: ReconciliationInput,
  expected?: ReconciliationIdentity,
): Effect.fn.Return<
  {
    readonly accept: (
      tx: JazzTransaction,
    ) => Effect.Effect<
      ReconciliationResult & { readonly invoiceProjectionWritten: boolean },
      | SynzaError
      | JazzError
      | Effect.Error<ReturnType<typeof completeAssignmentLifecycle<SynzaError>>>
    >;
    readonly invoiceObservation: { readonly kind: "unobserved" } | { readonly kind: "verified" };
  },
  SynzaError
> {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(publicBillingError));
  const readLocal = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const identity = yield* readReconciliationRows(tx, options.tables, requested.operationId);
    const original = identity.original;
    if (
      original.outcome === "closedWithoutActivation" &&
      original.terminalReason === "EXPIRED_UNPAID_SUBSCRIPTION"
    )
      return { original };
    return yield* captureReconciliation(
      yield* readReconciliationFacts(tx, options.tables, identity),
      requested,
      expected,
    );
  });
  const local = yield* transaction(readLocal);
  const original = local.original;
  if (
    original.outcome === "closedWithoutActivation" &&
    original.terminalReason === "EXPIRED_UNPAID_SUBSCRIPTION"
  ) {
    if (!expected) return yield* Effect.fail(unknownEvidence());
    return {
      invoiceObservation: { kind: "unobserved" },
      accept: Effect.fnUntraced(function* (tx: JazzTransaction) {
        const state = yield* readCheckoutOwnership(tx, options.tables, requested.operationId);
        if (
          state.operation.outcome !== original.outcome ||
          state.operation.terminalReason !== original.terminalReason ||
          state.operation.subscriptionId !== expected.subscriptionId ||
          state.operation.planVersionId !== expected.planVersionId ||
          state.stripeCustomerId !== expected.stripeCustomerId ||
          state.operation.accountId !== expected.accountId ||
          state.operation.livemode !== expected.livemode
        )
          return yield* Effect.fail(conflict());
        return { changed: false, result: acceptedResult, invoiceProjectionWritten: false };
      }),
    };
  }
  if (!("input" in local)) return yield* Effect.fail(conflict());
  const captured = local;
  const { input } = captured;
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(unknownEvidence),
  );
  if (destination.scope !== captured.scope) return yield* Effect.fail(unknownEvidence());
  if (
    captured.original.accountId !== destination.accountId ||
    captured.original.livemode !== destination.livemode
  )
    return yield* Effect.fail(unknownEvidence());
  const verifiedAt = yield* DateTime.nowAsDate;
  const sourceTerms = captured.sourceTerms;
  const sourcePriceTerms = captured.sourcePriceTerms;
  const verified: {
    readonly evidence: AssignmentLifecycleEvidence;
    readonly payment: VerifiedSubscriptionEvidence | null;
    readonly values: Parameters<typeof writeAssignmentObservation>[3] | null;
  } = yield* Effect.gen(function* () {
    if (input.kind === "coverage") {
      const expectedInvoiceRevision = yield* transaction((tx) =>
        readInvoiceRevision(tx, options.tables, input.invoiceId, destination),
      );
      const subscription = yield* readStripe(() =>
        stripe.subscriptions.retrieve(captured.subscriptionId, {}, stripeRequestOptions),
      );
      const price = yield* readStripe(() =>
        stripe.prices.retrieve(sourceTerms.priceId, {}, stripeRequestOptions),
      );
      const taxTreatment = yield* readPriceTaxTreatment(stripe, price, sourcePriceTerms.currency);
      const { invoice, lines } = yield* readSettlementInvoice(stripe, input.invoiceId);
      const evidence = yield* Effect.try({
        try: () =>
          verifySubscriptionEvidence({
            subscription,
            items: [],
            price,
            taxTreatment,
            invoice,
            lines,
            invoiceRevision: expectedInvoiceRevision,
            operationId: input.operationId,
            planVersionId: captured.target.id,
            stripeCustomerId: captured.stripeCustomerId,
            priceId: sourceTerms.priceId,
            terms: sourcePriceTerms,
            now: verifiedAt,
            intent: {
              kind: "coverage",
              subscriptionId: captured.subscriptionId,
              invoiceId: input.invoiceId,
              subscriptionItemId: sourceTerms.subscriptionItemId,
              ...(captured.operation.id !== captured.original.id
                ? {
                    invoiceCorrelation: {
                      operationId: captured.original.id,
                      planVersionId: captured.original.planVersionId,
                    },
                  }
                : {}),
              livemode: destination.livemode,
            },
          }),
        catch: unknownEvidence,
      });
      if (!evidence) return yield* Effect.fail(unknownEvidence());
      // @lat: [[subscriptions#Accepted access]]
      // Historical settlement updates financial facts only. Every access
      // extension requires current applied source terms, even for touching proof.
      const periodStartsAt = new Date(evidence.periodStartsAt);
      const periodEndsAt = new Date(evidence.periodEndsAt);
      const coverage = {
        startsAt: periodStartsAt,
        endsAt: periodEndsAt,
        verifiedAt: new Date(evidence.verifiedAt),
      };
      const decisionAt = yield* DateTime.nowAsDate;
      const coverageChange = yield* Effect.try({
        try: () => assignmentCoverageChangeAt(captured.assignment, coverage, decisionAt),
        catch: unknownEvidence,
      });
      const establishesCurrentTerms = coverageChange !== "unchanged";
      if (establishesCurrentTerms) {
        if (
          subscription.id !== captured.subscriptionId ||
          resourceId(subscription.customer) !== captured.stripeCustomerId ||
          subscription.livemode !== destination.livemode ||
          subscription.currency !== sourcePriceTerms.currency ||
          subscription.collection_method !== "charge_automatically" ||
          subscription.status !== "active" ||
          subscription.pending_update === undefined ||
          subscription.trial_start !== null ||
          subscription.trial_end !== null ||
          subscription.pause_collection !== null
        )
          return yield* Effect.fail(unknownEvidence());
        const items = yield* completeListEffect(() =>
          stripe.subscriptionItems.list(
            { subscription: captured.subscriptionId, limit: 100 },
            stripeRequestOptions,
          ),
        ).pipe(Effect.mapError(unknownEvidence));
        const item = yield* Effect.try({
          try: () =>
            readCurrentSubscriptionItem(
              subscription,
              items,
              sourceTerms.priceId,
              sourcePriceTerms,
              taxTreatment,
            ),
          catch: unknownEvidence,
        });
        if (
          item.id !== sourceTerms.subscriptionItemId ||
          new Date(item.current_period_start * 1000).toISOString() !== evidence.periodStartsAt ||
          new Date(item.current_period_end * 1000).toISOString() !== evidence.periodEndsAt
        )
          return yield* Effect.fail(unknownEvidence());
      }
      // @lat: [[stripe#Payment coverage evidence]]
      // Renewal may carry upgrade metadata. Its verified period must not start
      // before the independently retained source boundary.
      if (
        captured.boundary !== undefined &&
        Date.parse(evidence.periodStartsAt) < captured.boundary * 1000
      )
        return yield* Effect.fail(unknownEvidence());
      return {
        evidence: {
          kind: establishesCurrentTerms ? ("service" as const) : ("settlement" as const),
          customerRowId: captured.operation.customerId,
          planVersionId: captured.assignment.planVersionId,
          purchaseId: input.operationId,
          verifiedAt: new Date(evidence.verifiedAt),
          coverage,
        },
        payment: evidence,
        values: null,
      };
    }

    const { subscription, items } = yield* readSubscriptionObservation(
      stripe,
      captured.subscriptionId,
    );
    yield* Effect.try({
      try: () =>
        requireEvidence(
          subscription.id === captured.subscriptionId &&
            resourceId(subscription.customer) === captured.stripeCustomerId &&
            subscription.livemode === destination.livemode &&
            subscription.collection_method === "charge_automatically" &&
            subscription.pending_update === null &&
            subscription.trial_start === null &&
            subscription.trial_end === null &&
            subscription.pause_collection === null &&
            Predicate.isObjectOrArray(subscription.metadata) &&
            typeof subscription.cancel_at_period_end === "boolean",
        ),
      catch: unknownEvidence,
    });
    if (items.length !== 1 || items[0]?.id !== sourceTerms.subscriptionItemId)
      return yield* Effect.fail(unknownEvidence());
    const item = items[0]!;

    // @lat: [[subscriptions#External changes]]
    // Source terms must still match. Status/cancellation alone cannot authorize
    // external Plan import, coverage extension, or a newly paid target.
    const taxTreatment = yield* readPriceTaxTreatment(
      stripe,
      item.price,
      sourcePriceTerms.currency,
    );
    yield* Effect.try({
      try: () =>
        readCurrentSubscriptionItem(
          subscription,
          items,
          sourceTerms.priceId,
          sourcePriceTerms,
          taxTreatment,
        ),
      catch: unknownEvidence,
    });
    if (subscription.currency !== sourcePriceTerms.currency)
      return yield* Effect.fail(unknownEvidence());
    const values = {
      status: subscription.status,
      cancelAtPeriodEnd: subscription.cancel_at_period_end,
      itemPeriods: [
        {
          subscriptionItemId: item.id,
          periodStartAt: new Date(item.current_period_start * 1000).toISOString(),
          periodEndAt: new Date(item.current_period_end * 1000).toISOString(),
        },
      ],
    };
    const endedAt = subscription.status === "canceled" ? subscription.ended_at : null;
    if (
      // @lat: [[subscriptions#Cross-currency replacement]]
      // The retained operation owns this source. Exact resulting cancellation
      // and paid-period closure do not require mutable metadata provenance.
      (captured.crossCurrencySource
        ? subscription.schedule !== null ||
          item.current_period_end !== captured.boundary ||
          (subscription.status === "active" &&
            (!subscription.cancel_at_period_end || subscription.cancel_at !== captured.boundary)) ||
          (subscription.status === "canceled" &&
            (endedAt !== captured.boundary ||
              subscription.canceled_at === null ||
              !Number.isSafeInteger(subscription.canceled_at) ||
              subscription.canceled_at < item.current_period_start ||
              subscription.canceled_at >= captured.boundary! ||
              subscription.cancellation_details?.reason !== "cancellation_requested" ||
              (subscription.cancel_at !== null && subscription.cancel_at !== captured.boundary)))
        : subscription.metadata[operationMetadataKey] !== captured.original.id ||
          subscription.metadata[versionMetadataKey] !== captured.original.planVersionId) ||
      (subscription.status !== "active" && subscription.status !== "canceled") ||
      (subscription.status === "canceled" &&
        (endedAt === null ||
          !Number.isSafeInteger(endedAt) ||
          endedAt * 1000 > verifiedAt.getTime())) ||
      (subscription.cancel_at_period_end &&
        subscription.status !== "canceled" &&
        subscription.cancel_at !== item.current_period_end) ||
      (subscription.status === "active" &&
        !subscription.cancel_at_period_end &&
        subscription.cancel_at !== null)
    )
      return yield* Effect.fail(unknownEvidence());
    if (
      endedAt === null &&
      !subscription.cancel_at_period_end &&
      resourceId(subscription.schedule) != null
    )
      return yield* Effect.fail(conflict());
    return {
      evidence: {
        customerRowId: captured.operation.customerId,
        planVersionId: captured.assignment.planVersionId,
        purchaseId: input.operationId,
        verifiedAt,
        ...(endedAt !== null
          ? { kind: "terminated" as const, terminatedAt: new Date(endedAt * 1000) }
          : {
              kind: "cutoff" as const,
              endsAt: subscription.cancel_at_period_end
                ? new Date(item.current_period_end * 1000)
                : null,
            }),
      },
      payment: null,
      values: { ...values, subscriptionScheduleId: resourceId(subscription.schedule) ?? null },
    };
  });
  return {
    invoiceObservation: verified.payment ? { kind: "verified" } : { kind: "unobserved" },
    accept: Effect.fnUntraced(function* (tx: JazzTransaction) {
      const current = yield* readLocal(tx);
      if (!("input" in current)) return yield* Effect.fail(conflict());
      yield* unchanged(captured, current);
      const now = yield* DateTime.nowAsDate;
      const evidence = verified.evidence;
      const completion = yield* completeAssignmentLifecycle(
        tx,
        options.tables,
        current.assignment.id,
        {
          now,
          providerFacts: makePurchaseFacts(options.tables),
          ...(input.kind === "coverage"
            ? {}
            : {
                occupiedPlanVersions: (tx: JazzTransaction, customerId: string) =>
                  occupiedPlanVersions(tx, options.tables, customerId),
              }),
          evidence,
        },
      );
      const invoiceProjectionWritten = verified.payment
        ? yield* acceptAcquiredInvoiceObservation(
            tx,
            options.tables,
            {
              ...destination,
              stripeCustomerId: current.operation.stripeCustomerId!,
              invoiceId: verified.payment.invoice.id,
              type: "invoice.paid",
            },
            {
              invoice: verified.payment.invoice,
              expectedRevision: verified.payment.invoiceRevision,
            },
            "subscriptionAcceptance",
          )
        : false;
      // History carries no current provider observation. Other evidence updates
      // the creator resolved from this same transaction's stage facts.
      if (verified.values && current.observation)
        yield* writeAssignmentObservation(tx, options.tables, current.observation, verified.values);
      return {
        changed:
          completion.changed ||
          (evidence.kind === "cutoff" &&
            current.operation.cancelAtPeriodEnd !== verified.values?.cancelAtPeriodEnd),
        result: acceptedResult,
        invoiceProjectionWritten,
      };
    }),
  };
});

const unchanged = Effect.fnUntraced(function* (
  captured: Effect.Success<ReturnType<typeof captureReconciliation>>,
  current: Effect.Success<ReturnType<typeof captureReconciliation>>,
) {
  if (
    current.original.id !== captured.original.id ||
    current.original.customerId !== captured.original.customerId ||
    current.original.sourceAssignmentId !== captured.original.sourceAssignmentId ||
    current.original.sourceSubscriptionId !== captured.original.sourceSubscriptionId ||
    current.original.planVersionId !== captured.original.planVersionId ||
    current.operation.id !== captured.operation.id ||
    current.operation.stripeId !== captured.operation.stripeId ||
    current.operation.resultAssignmentId !== captured.operation.resultAssignmentId ||
    current.assignment.id !== captured.assignment.id ||
    current.assignment.sourceAssignmentId !== captured.assignment.sourceAssignmentId ||
    current.target.id !== captured.target.id ||
    current.subscriptionId !== captured.subscriptionId ||
    current.stripeCustomerId !== captured.stripeCustomerId ||
    current.scope !== captured.scope ||
    current.original.originalScheduleId !== captured.original.originalScheduleId ||
    current.original.sourceCancellationConfirmed !==
      captured.original.sourceCancellationConfirmed ||
    current.assignment.acceptedFuturePurchaseId !== captured.assignment.acceptedFuturePurchaseId
  )
    return yield* Effect.fail(conflict());
  if (!Equal.equals(mutableReconciliationFence(current), mutableReconciliationFence(captured)))
    return yield* Effect.fail(conflict());
});

function mutableReconciliationFence(
  captured: Effect.Success<ReturnType<typeof captureReconciliation>>,
) {
  return {
    original: subscriptionObservationFence(captured.original),
    owner:
      captured.operation.id === captured.original.id
        ? undefined
        : subscriptionObservationFence(captured.operation),
    boundary: captured.boundary,
    crossCurrencySource: captured.crossCurrencySource,
    sourceTerms: captured.sourceTerms,
    sourcePriceTerms: captured.sourcePriceTerms,
    assignmentEffectiveAt: captured.assignment.effectiveAt,
    assignmentEndedAt: captured.assignment.endedAt,
    coverageStartsAt: captured.assignment.coverageStartsAt,
    coverageEndsAt: captured.assignment.coverageEndsAt,
    targetAmountMinor: captured.target.amountMinor,
    targetCurrency: captured.target.currency,
    targetInterval: captured.target.billingInterval,
    targetTaxTreatment: captured.target.taxTreatment,
    observation: captured.observation?.fact,
  };
}

const unavailableLifecycleClaim = () =>
  new SynzaError({ code: "CONFLICT", message: "Webhook processing ownership is unavailable." });

const readReconciledCustomerId = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PaidPurchaseTables,
  operationId: string,
) {
  const operations = yield* tx.all(tables.synza_purchases.where({ id: operationId }));
  const operation = operations[0];
  if (operations.length !== 1 || !operation) return yield* Effect.fail(unavailableLifecycleClaim());
  const customers = yield* tx.all(tables.synza_customers.where({ id: operation.customerId }));
  const customer = customers[0];
  if (customers.length !== 1 || !customer) return yield* Effect.fail(unavailableLifecycleClaim());
  return customer.customerId;
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Receipt ownership cannot authorize another operation or mutable input.
export const consumeSubscriptionUpdate = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & {
    readonly tables: PaidPurchaseTables & WebhookTables & SubscriptionReadTables;
    readonly on?: SubscriptionCallbacks | undefined;
  },
  input: { readonly eventRowId: string; readonly claimId: string },
  processingInput: Extract<WebhookProcessingInput, { kind: "lifecycle" }>,
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const on = options.on ? { ...options.on } : undefined;
  const { original, target, initialActivation } = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const { original } = yield* readReconciliationRows(
        tx,
        options.tables,
        processingInput.operationId,
      );
      const versions = yield* tx.all(
        options.tables.synza_products.where({ id: original.planVersionId }),
      );
      const target = versions[0];
      if (versions.length !== 1 || !target) return yield* Effect.fail(unknownEvidence());
      return {
        original,
        target,
        initialActivation: yield* isInitialActivation(tx, options.tables, original, target),
      };
    }),
  ).pipe(Effect.mapError(publicBillingError));
  const prepared = initialActivation
    ? yield* prepareInitialPurchase(options, original.id, processingInput)
    : original.outcome === "scheduled" || target.amountMinor === null
      ? yield* prepareScheduledActivation(options, original.id, processingInput)
      : yield* prepareExistingAssignmentReconciliation(
          options,
          { kind: processingInput.kind, operationId: original.id },
          processingInput,
        );
  const accepted = yield* billingTransaction(options.db, (tx) =>
    acceptWebhookClaim(tx, options.tables, input, processingInput, (tx) =>
      Effect.gen(function* () {
        const result = yield* prepared.accept(tx);
        const customerId = yield* readReconciledCustomerId(
          tx,
          options.tables,
          processingInput.operationId,
        );
        return { changed: result.changed, customerId };
      }),
    ),
  ).pipe(
    Effect.map(Option.getOrElse(() => ({ changed: false, customerId: null }))),
    Effect.mapError(webhookCompletionError),
  );
  if (accepted.changed && accepted.customerId !== null)
    yield* notifySubscriptionChange(
      { ...options, on, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
      accepted.customerId,
    );
  return { changed: accepted.changed };
});

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// Original invoice identity selects the coverage verifier. It does not import
// current terms, activate upgrades, or project arbitrary invoices.
const acceptInvoicePaidNotification = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & {
    readonly tables: PaidPurchaseTables & WebhookTables & SubscriptionReadTables;
    readonly on?: SubscriptionCallbacks | undefined;
  },
  input: { readonly eventRowId: string; readonly claimId: string },
  processingInput: Extract<WebhookProcessingInput, { kind: "invoicePaid" }>,
): Effect.fn.Return<
  {
    readonly changed: boolean;
    readonly customerId: string | null;
    readonly initialActivation: boolean;
    readonly scheduledActivation: boolean;
  },
  WebhookProcessingFailure
> {
  const readOriginal = (tx: JazzTransaction) =>
    Effect.gen(function* () {
      const rows = yield* readReconciliationRows(tx, options.tables, processingInput.operationId);
      const versions = yield* tx.all(
        options.tables.synza_products.where({ id: rows.original.planVersionId }),
      );
      if (versions.length !== 1 || !versions[0]) return yield* Effect.fail(unknownEvidence());
      return {
        ...rows,
        initialActivation: yield* isInitialActivation(
          tx,
          options.tables,
          rows.original,
          versions[0],
        ),
      };
    });
  const { original, initialActivation } = yield* billingTransaction(options.db, readOriginal).pipe(
    Effect.mapError(publicBillingError),
  );
  const scheduledActivation = original.outcome === "scheduled";
  let prepared:
    | Effect.Success<ReturnType<typeof prepareExistingAssignmentReconciliation>>
    | Effect.Success<ReturnType<typeof prepareInitialPurchase>>
    | Effect.Success<ReturnType<typeof prepareScheduledActivation>>
    | undefined = scheduledActivation
    ? yield* prepareScheduledActivation(
        options,
        original.id,
        processingInput,
        processingInput.invoiceId,
      )
    : initialActivation
      ? yield* prepareInitialPurchase(
          options,
          original.id,
          processingInput,
          processingInput.invoiceId,
        )
      : undefined;
  if (prepared?.invoiceObservation.kind === "unobserved") {
    // A concurrent activation has no acquired invoice. Its receipt still owns
    // the original financial observation; rebind coverage once after acceptance.
    const current = yield* billingTransaction(options.db, readOriginal).pipe(
      Effect.mapError(publicBillingError),
    );
    if (current.original.outcome === "accepted") prepared = undefined;
  }
  prepared ??= yield* prepareExistingAssignmentReconciliation(
    options,
    { kind: "coverage", operationId: original.id, invoiceId: processingInput.invoiceId },
    processingInput,
  );
  const reconciliation = prepared;
  // @lat: [[stripeNotifications#Notifications and reconciliation]]
  // Coverage supplies its one verified projection. Other routes can accept
  // terminal replay or pending direct work without establishing paid coverage.
  const invoiceObservation = reconciliation.invoiceObservation;
  const observation =
    invoiceObservation.kind === "unobserved"
      ? yield* prepareInvoiceObservation(options, processingInput)
      : undefined;
  const accepted = yield* billingTransaction(options.db, (tx) =>
    acceptWebhookClaim(tx, options.tables, input, processingInput, (tx) =>
      Effect.gen(function* () {
        const stage: Effect.Effect<
          { readonly changed: boolean; readonly invoiceProjectionWritten: boolean },
          Effect.Error<ReturnType<typeof reconciliation.accept>>
        > = reconciliation.accept(tx);
        const result = observation ? yield* observation.accept(tx, stage) : yield* stage;
        if (!result.invoiceProjectionWritten && invoiceObservation.kind === "observed")
          yield* acceptAcquiredInvoiceObservation(
            tx,
            options.tables,
            processingInput,
            invoiceObservation,
            "subscriptionAcceptance",
          );
        const customerId = yield* readReconciledCustomerId(
          tx,
          options.tables,
          processingInput.operationId,
        );
        return { changed: result.changed, customerId };
      }),
    ),
  ).pipe(
    Effect.map(Option.getOrElse(() => ({ changed: false, customerId: null }))),
    Effect.mapError(webhookCompletionError),
  );
  return { ...accepted, initialActivation, scheduledActivation };
}, retryInvoiceObservation);

// @lat: [[appEvents#Dispatch and failures]]
// Callback work cannot retry invoice verification or reopen an accepted receipt.
export const consumeInvoicePaid = Effect.fnUntraced(function* (
  options: Parameters<typeof acceptInvoicePaidNotification>[0],
  input: Parameters<typeof acceptInvoicePaidNotification>[1],
  processingInput: Parameters<typeof acceptInvoicePaidNotification>[2],
) {
  const on = options.on ? { ...options.on } : undefined;
  const accepted = yield* acceptInvoicePaidNotification(options, input, processingInput);
  if (
    (accepted.initialActivation || accepted.scheduledActivation) &&
    accepted.changed &&
    accepted.customerId !== null
  )
    yield* notifySubscriptionChange(
      { ...options, on, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
      accepted.customerId,
    );
  return { changed: accepted.changed };
});
