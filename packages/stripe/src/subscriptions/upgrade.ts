import { DateTime, Effect, Equal, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  type SubscribeResult,
  notifySubscriptionChange,
  type SubscriptionCallbacks,
  completePurchase,
  decodeCapturedPurchaseTransition,
  assignmentStateAt,
} from "synza/subscription";

import {
  completeInvoiceObservation,
  acceptAcquiredInvoiceObservation,
  prepareInvoiceObservation,
  retryInvoiceObservation,
} from "#invoices/observations.ts";
import { readInvoiceRevision } from "#invoices/projection.ts";
import { readInvoiceLines } from "#invoices/provider.ts";
import { makeStripeClient } from "#provider/client.ts";
import { isWithinStripeRetryWindow, stripeRequestOptions } from "#provider/requestPolicy.ts";
import { instant, completeListEffect, resourceId } from "#provider/resources.ts";
import { stripeDestination } from "#provider/scope.ts";
import { acceptedPurchaseResult as acceptedResult } from "#subscriptions/acceptPaid.ts";
import {
  stageUpgradeFutureClearance,
  verifyScheduleRelease,
  verifyCancellationCleared,
  transitionMetadata,
} from "#subscriptions/changeFuture.ts";
import type {
  PurchaseExecutionConfig,
  PaidPurchaseExecutionTables as PaidPurchaseTables,
} from "#subscriptions/execute.ts";
import { resolveAssignmentObservation } from "#subscriptions/observations.ts";
import { invoiceContinuation } from "#subscriptions/paymentContinuation.ts";
import { readPreparedSource } from "#subscriptions/purchase.ts";
import {
  acceptedCreators,
  readMappedAppliedTerms,
  readPurchaseOwnershipState,
  verifiedPaidRequestCorrelation,
  checkOperationCorrelation,
  assertOperationScope,
  readPurchaseActionIdentity,
  clearPurchaseAction,
  samePurchaseAction,
  type PaidClearancePhase,
} from "#subscriptions/purchase.ts";
import { clearanceReached, stripeDate } from "#subscriptions/purchase.ts";
import { readUpgradeAction, purchaseActionRequestId } from "#subscriptions/purchase.ts";
import { makeSubscriptionRead, type SubscriptionReadTables } from "#subscriptions/read.ts";
import { webhookCompletionError, type WebhookProcessingFailure } from "#webhooks/inbox.ts";
import { acceptWebhookClaim, type WebhookTables } from "#webhooks/inbox.ts";
import type { WebhookProcessingInput } from "#webhooks/input.ts";

import {
  readPriceTaxTreatment,
  readSubscriptionObservation,
  verifyAppliedSubscriptionTerms,
} from "./appliedTerms.ts";
import { makePurchaseFacts } from "./purchase.ts";

type Options = PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables };
export type UpgradeObservation = {
  readonly invoiceId: string | null;
  readonly requestKey: string | null;
};
const unknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "The original upgrade requires verification.",
  });
const conflict = () =>
  new SynzaError({ code: "CONFLICT", message: "Upgrade ownership or eligibility changed." });

// @lat: [[stripe#Subscription operations]]
// Resolve the original invoice/action before observation-only processing.
const readUpgradeNotificationBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: { readonly tables: PaidPurchaseTables },
  input: {
    readonly stripeCustomerId: string;
    readonly subscriptionId: string;
    readonly accountId: string;
    readonly livemode: boolean;
    readonly type: string;
    readonly invoiceId: string | null;
    readonly requestKey: string | null;
    readonly operationId: string | null;
    readonly planVersionId: string | null;
    readonly metadataRequestId: string | null;
  },
) {
  const associations = yield* tx.all(
    options.tables.synza_stripe_customer.where({
      stripeCustomerId: input.stripeCustomerId,
    }),
  );
  const association = associations[0];
  if (associations.length !== 1 || !association) return yield* Effect.fail(unknown());
  const customers = yield* tx.all(
    options.tables.synza_customers.where({ id: association.customerId }),
  );
  const customer = customers[0];
  if (customers.length !== 1 || !customer || customer.removalId !== null)
    return yield* Effect.fail(unknown());
  const { operations } = yield* readPurchaseOwnershipState(tx, options.tables, {
    customerId: customer.id,
  });
  const candidates = [];
  let unboundUpgrade = false;
  for (const operation of operations) {
    if (operation.sourceSubscriptionId !== input.subscriptionId) continue;
    const request = yield* readUpgradeAction(operation);
    yield* checkOperationCorrelation(operation).pipe(Effect.mapError(unknown));
    const requestId = operation.upgradeInvoiceId
      ? purchaseActionRequestId(operation, "upgrade")
      : request?.requestId;
    const invoiceId = operation.upgradeInvoiceId ?? request?.observedResourceId;
    if (!requestId) {
      if (
        operation.preparedSourceInvoiceId !== null &&
        input.operationId === operation.id &&
        input.planVersionId === operation.planVersionId
      )
        return yield* Effect.fail(unknown());
      continue;
    }
    if (operation.outcome === "unresolved" && !invoiceId) unboundUpgrade = true;
    const exactInvoice = input.invoiceId !== null && invoiceId === input.invoiceId;
    const exactRequest =
      requestId === input.requestKey ||
      (input.operationId === operation.id &&
        input.metadataRequestId === requestId &&
        input.planVersionId === operation.planVersionId);
    if (!exactInvoice && !exactRequest) continue;
    if (invoiceId && input.invoiceId && invoiceId !== input.invoiceId) {
      if (requestId === input.requestKey) return yield* Effect.fail(unknown());
      // Copied metadata cannot replace the frozen original invoice.
      continue;
    }
    if (operation.outcome === "accepted" || operation.outcome === "closedWithoutActivation") {
      if (!operation.upgradeInvoiceId) return yield* Effect.fail(unknown());
    } else if (!request) return yield* Effect.fail(unknown());
    if (operation.accountId !== input.accountId || operation.livemode !== input.livemode)
      return yield* Effect.fail(unknown());
    candidates.push({ operation, request, customer });
  }
  // An unbound request can still own this delivery; absence is not nonexecution.
  if (
    candidates.length === 0 &&
    !unboundUpgrade &&
    input.invoiceId !== null &&
    input.type.startsWith("invoice.")
  )
    return undefined;
  if (candidates.length !== 1 || !candidates[0]) return yield* Effect.fail(unknown());
  return candidates[0];
});
const transaction = <A, E>(options: Options, body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
  billingTransaction(options.db, body).pipe(Effect.mapError(publicBillingError));
const readUpgradeNativeCapture = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: { readonly tables: PaidPurchaseTables },
  operationId: string,
  loadedNativeOwnership?: Effect.Success<ReturnType<typeof readPurchaseOwnershipState>>,
) {
  const { tables } = options;
  const facts =
    loadedNativeOwnership ?? (yield* readPurchaseOwnershipState(tx, tables, { id: operationId }));
  const { sourceOwners, association } = facts;
  const operations = facts.operations.filter((row) => row.id === operationId);
  const operation = operations[0];
  if (
    operations.length !== 1 ||
    !operation ||
    !operation.sourceAssignmentId ||
    !operation.sourceSubscriptionId
  )
    return yield* Effect.fail(unknown());
  const customers = yield* tx.all(tables.synza_customers.where({ id: operation.customerId }));
  const customer = customers[0];
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ id: operation.sourceAssignmentId }),
  );
  const source = assignments[0];
  const versions = yield* tx.all(
    tables.synza_products.where({
      id: { in: [...new Set([source?.planVersionId ?? "", operation.planVersionId])] },
    }),
  );
  const sourceVersion = versions.find((row) => row.id === source?.planVersionId);
  const target = versions.find((row) => row.id === operation.planVersionId);
  const owners = acceptedCreators(sourceOwners, operation.sourceAssignmentId);
  const owner = owners[0];
  if (
    assignments.length !== 1 ||
    !source ||
    source.customerId !== operation.customerId ||
    owners.length !== 1 ||
    !owner ||
    owner.planVersionId !== source.planVersionId ||
    owner.subscriptionId !== operation.sourceSubscriptionId
  )
    return yield* Effect.fail(unknown());
  yield* checkOperationCorrelation(owner);
  const { applied, mapping: sourceMapping } = yield* readMappedAppliedTerms(tx, tables, owner);
  const targetMappings = yield* tx.all(
    tables.synza_stripe_product.where({ planVersionId: operation.planVersionId }),
  );
  const targetMapping = targetMappings[0];
  if (
    customers.length !== 1 ||
    !customer ||
    !source ||
    !sourceVersion ||
    !target ||
    sourceVersion.amountMinor === null ||
    target.amountMinor === null ||
    (sourceVersion.billingInterval !== "month" && sourceVersion.billingInterval !== "year") ||
    sourceVersion.groupId === null ||
    sourceVersion.groupId !== target.groupId ||
    !association?.stripeCustomerId ||
    targetMappings.length !== 1 ||
    !sourceMapping?.stripePriceId ||
    !sourceMapping.stripeProductId ||
    !targetMapping?.stripePriceId ||
    !targetMapping.stripeProductId ||
    !targetMapping.mappingVerifiedAt ||
    !sourceMapping.publicationScope ||
    sourceMapping.publicationScope !== targetMapping.publicationScope
  )
    return yield* Effect.fail(unknown());
  const request = yield* readPurchaseActionIdentity(operation);
  yield* checkOperationCorrelation(operation);
  const sourceObservation = yield* Effect.try({
    try: () =>
      resolveAssignmentObservation(
        {
          customerId: customer.id,
          assignmentId: source.id,
          planVersionId: source.planVersionId,
          subscriptionId: operation.sourceSubscriptionId!,
        },
        { assignment: source, owners: sourceOwners },
      ),
    catch: unknown,
  });
  const prepared = yield* Effect.try({
    try: () => readPreparedSource(operation),
    catch: unknown,
  });
  return {
    operation,
    customer,
    source,
    sourceVersion,
    target,
    association,
    sourceMapping,
    targetMapping,
    request,
    owner,
    applied,
    sourceObservation,
    prepared,
  };
});
type UpgradeCapture = Effect.Success<ReturnType<typeof readUpgradeNativeCapture>>;

// Decode retained intent once at dispatch. Later fences check native identity.
export const readUpgradeCapture = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: { readonly tables: PaidPurchaseTables },
  operationId: string,
  loadedNativeOwnership?: Effect.Success<ReturnType<typeof readPurchaseOwnershipState>>,
) {
  const capture = yield* readUpgradeNativeCapture(tx, options, operationId, loadedNativeOwnership);
  const kind = decodeCapturedPurchaseTransition(
    capture.sourceVersion,
    capture.target,
    capture.source.planVersionId === capture.target.id,
    capture.operation.replacementTiming,
  );
  if (capture.operation.outcome === "unresolved" && kind !== "upgrade")
    return yield* Effect.fail(unknown());
  return capture;
});

const requireUpgradeAction = Effect.fnUntraced(function* (state: UpgradeCapture) {
  const request = state.request;
  if (
    !request ||
    request.step !== "upgrade" ||
    typeof request.livemode !== "boolean" ||
    typeof request.accountId !== "string" ||
    !request.firstAttemptAt ||
    `${request.accountId}:${request.livemode}` !== state.sourceMapping.publicationScope
  )
    return yield* Effect.fail(unknown());
  if (!state.prepared?.invoiceId) return yield* Effect.fail(unknown());
  const second = Math.floor(request.firstAttemptAt.getTime() / 1000);
  if (second < state.prepared.periodStartsAt || second >= state.prepared.boundary)
    return yield* Effect.fail(unknown());
  return request;
});

// @lat: [[subscriptions#Immediate upgrade charges]], [[stripe#Payment coverage evidence]]
// The caller binds the original invoice. Its settlement is separate from
// current applied target terms.
const invoiceEvidence = Effect.fnUntraced(function* (
  stripe: Stripe,
  state: UpgradeCapture,
  invoiceId: string,
  invoice: Stripe.Invoice,
) {
  const request = yield* requireUpgradeAction(state);
  const context = state.prepared!;
  const prorationDate = Math.floor(request.firstAttemptAt.getTime() / 1000);
  const item = { id: state.applied.subscriptionItemId, price: state.targetMapping.stripePriceId! };
  const currency = state.target.currency;
  if (!currency) return yield* Effect.fail(unknown());
  const subscriptionId = state.operation.sourceSubscriptionId!;
  const resetBillingPeriod = state.sourceVersion.billingInterval !== state.target.billingInterval;
  function requireEvidence(condition: unknown): asserts condition {
    if (!condition) throw unknown();
  }
  const paid = yield* Effect.try({
    try: () => {
      requireEvidence(
        [
          invoiceId,
          subscriptionId,
          item.id,
          item.price,
          state.targetMapping.stripeProductId,
          state.association.stripeCustomerId,
          state.operation.id,
          currency,
        ].every((id) => !!id) &&
          context.periodStartsAt <= prorationDate &&
          prorationDate < context.boundary,
      );
      instant(context.periodStartsAt);
      instant(context.boundary);
      instant(prorationDate);
      requireEvidence(
        invoice.id === invoiceId &&
          invoice.livemode === request.livemode &&
          resourceId(invoice.customer) === state.association.stripeCustomerId &&
          invoice.currency === currency &&
          invoice.parent?.type === "subscription_details" &&
          resourceId(invoice.parent.subscription_details?.subscription) === subscriptionId &&
          invoice.billing_reason === "subscription_update",
      );
      if (invoice.status === "open" || invoice.status === "draft") return false;
      requireEvidence(invoice.status === "paid");
      return true;
    },
    catch: unknown,
  });
  if (!paid) return undefined;
  const lines = yield* readInvoiceLines(stripe, invoiceId, invoice).pipe(Effect.mapError(unknown));
  return yield* Effect.try({
    try: () => {
      const targetLines = lines.filter((line) => {
        const parent = line.parent?.subscription_item_details;
        return (
          line.invoice === invoiceId &&
          line.livemode === invoice.livemode &&
          line.parent?.type === "subscription_item_details" &&
          parent?.subscription === subscriptionId &&
          parent.subscription_item === item.id &&
          line.pricing?.type === "price_details" &&
          resourceId(line.pricing.price_details?.price) === item.price &&
          line.pricing.price_details?.product === state.targetMapping.stripeProductId
        );
      });
      requireEvidence(targetLines.length === 1);
      const target = targetLines[0]!;
      // Invalid quantity, currency or period cannot hide a second target line.
      requireEvidence(
        target.currency === currency &&
          target.quantity === 1 &&
          (target.quantity_decimal == null ||
            target.quantity_decimal.toString().replace(/\.0+$/, "") === "1") &&
          target.parent?.subscription_item_details?.proration === !resetBillingPeriod,
      );
      instant(target.period.start);
      instant(target.period.end);
      requireEvidence(
        resetBillingPeriod
          ? target.period.start >= prorationDate &&
              target.period.start < context.boundary &&
              target.period.end > target.period.start
          : target.period.start === prorationDate && target.period.end === context.boundary,
      );
      return {
        invoice,
        periodStartsAt: resetBillingPeriod ? target.period.start : context.periodStartsAt,
        periodEndsAt: resetBillingPeriod ? target.period.end : context.boundary,
      };
    },
    catch: unknown,
  });
});

// @lat: [[subscriptions#Immediate upgrade charges]]
// Verify the source obligation before cleanup can remove future intent or
// before Stripe can credit unused source service.
function verifySourceSubscription(subscription: Stripe.Subscription, capture: UpgradeCapture) {
  const item = subscription.items.data[0];
  if (
    subscription.id !== capture.operation.sourceSubscriptionId ||
    resourceId(subscription.customer) !== capture.association.stripeCustomerId ||
    subscription.livemode !== capture.operation.livemode ||
    subscription.status === "canceled" ||
    subscription.collection_method !== "charge_automatically" ||
    subscription.pending_update !== null ||
    subscription.trial_end !== null ||
    subscription.pause_collection !== null ||
    subscription.items.has_more ||
    subscription.items.data.length !== 1 ||
    !item ||
    item.id !== capture.applied.subscriptionItemId ||
    item.price.id !== capture.applied.priceId ||
    item.quantity !== 1
  )
    throw unknown();
  const period = {
    periodStartsAt: item.current_period_start,
    boundary: item.current_period_end,
    billingCycleAnchor: subscription.billing_cycle_anchor,
  };
  stripeDate(period.periodStartsAt);
  stripeDate(period.boundary);
  stripeDate(period.billingCycleAnchor);
  if (
    period.periodStartsAt >= period.boundary ||
    period.billingCycleAnchor > period.periodStartsAt ||
    (capture.prepared &&
      (capture.prepared.periodStartsAt !== period.periodStartsAt ||
        capture.prepared.boundary !== period.boundary ||
        capture.prepared.billingCycleAnchor !== period.billingCycleAnchor))
  )
    throw unknown();
  return period;
}

function verifyClearSource(subscription: Stripe.Subscription, capture: UpgradeCapture) {
  verifySourceSubscription(subscription, capture);
  if (
    subscription.schedule !== null ||
    subscription.cancel_at_period_end ||
    subscription.cancel_at !== null
  )
    throw conflict();
}

const hasCardCollection = (subscription: Stripe.Subscription) =>
  subscription.payment_settings?.payment_method_types?.length === 1 &&
  subscription.payment_settings.payment_method_types[0] === "card";

const sourcePaymentRequirement = Effect.fnUntraced(function* (
  invoice: Stripe.Invoice,
  state: UpgradeCapture,
  livemode: boolean,
  prepared = state.prepared,
) {
  if (
    invoice.id !== prepared?.invoiceId ||
    invoice.livemode !== livemode ||
    resourceId(invoice.customer) !== state.association.stripeCustomerId ||
    resourceId(invoice.parent?.subscription_details?.subscription) !==
      state.operation.sourceSubscriptionId
  )
    return yield* Effect.fail(unknown());
  if (invoice.status === "paid") return undefined;
  const paymentRequired = () =>
    new SynzaError({
      code: "PAYMENT_REQUIRED",
      message: "Resolve the original source invoice before upgrading.",
    });
  if (invoice.status !== "open" || invoice.amount_remaining <= 0)
    return yield* Effect.fail(paymentRequired());
  return yield* invoiceContinuation(invoice, {
    invoiceId: prepared.invoiceId,
    stripeCustomerId: state.association.stripeCustomerId!,
    subscriptionId: state.operation.sourceSubscriptionId!,
    livemode,
  }).pipe(Effect.mapError(paymentRequired));
});

// Native local fences, not a fresh business selection or a whole Customer graph.
const checkUpgradeCapture = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: Options,
  capture: UpgradeCapture,
  loaded?: UpgradeCapture,
  allowTerminal = false,
) {
  const current = loaded ?? (yield* readUpgradeNativeCapture(tx, options, capture.operation.id));
  if (
    current.operation.outcome === "accepted" ||
    current.operation.outcome === "closedWithoutActivation"
  )
    return allowTerminal ? current : yield* Effect.fail(conflict());
  const now = yield* DateTime.nowAsDate;
  if (
    current.operation.outcome !== "unresolved" ||
    current.operation.resultAssignmentId !== null ||
    current.operation.clearancePhase !== capture.operation.clearancePhase ||
    current.customer.removalId !== null ||
    assignmentStateAt(current.source, now) !== "current" ||
    !Equal.equals(current.sourceObservation, capture.sourceObservation) ||
    current.source.id !== capture.source.id ||
    current.target.id !== capture.target.id ||
    current.owner.id !== capture.owner.id ||
    current.operation.sourceSubscriptionId !== capture.operation.sourceSubscriptionId ||
    current.association.stripeCustomerId !== capture.association.stripeCustomerId ||
    current.sourceMapping.publicationScope !== capture.sourceMapping.publicationScope ||
    current.sourceMapping.stripePriceId !== capture.sourceMapping.stripePriceId ||
    current.sourceMapping.stripeProductId !== capture.sourceMapping.stripeProductId ||
    current.targetMapping.stripePriceId !== capture.targetMapping.stripePriceId ||
    current.targetMapping.stripeProductId !== capture.targetMapping.stripeProductId ||
    current.applied.subscriptionItemId !== capture.applied.subscriptionItemId ||
    !Equal.equals(current.prepared, capture.prepared)
  )
    return yield* Effect.fail(conflict());
  return current;
});

export const continueUpgradePurchase = Effect.fnUntraced(function* (
  options: Options,
  captured: UpgradeCapture,
): Effect.fn.Return<{ readonly changed: boolean; readonly result: SubscribeResult }, SynzaError> {
  let clearanceChanged = false;
  return yield* Effect.gen(function* () {
    const operationId = captured.operation.id;
    let state = captured;
    if (state.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
    const admittedAt = yield* DateTime.nowAsDate;
    if (
      state.operation.outcome !== "unresolved" ||
      state.customer.removalId !== null ||
      assignmentStateAt(state.source, admittedAt) !== "current"
    )
      return yield* Effect.fail(conflict());
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
      Effect.mapError(unknown),
    );
    if (destination.scope !== state.sourceMapping.publicationScope)
      return yield* Effect.fail(unknown());
    if (
      state.request &&
      state.request.step !== "upgrade" &&
      state.request.step !== "releaseSchedule" &&
      state.request.step !== "clearCancellation" &&
      state.request.step !== "configureCardCollection"
    )
      return yield* Effect.fail(unknown());
    let subscription: Stripe.Subscription | undefined;
    let sourceInvoice: Stripe.Invoice | undefined;
    let paymentAdmittedFromVerifiedSource = false;
    // Preparation and the first real request share acceptance. Unpaid source
    // continuation retains preparation without authorizing a provider mutation.
    while (state.operation.outcome === "unresolved" && state.request?.step !== "upgrade") {
      let prepared = state.prepared;
      if (!prepared) {
        if (state.request || state.operation.upgradeInvoiceId) return yield* Effect.fail(unknown());
        subscription = yield* Effect.tryPromise({
          try: () =>
            stripe.subscriptions.retrieve(
              state.operation.sourceSubscriptionId!,
              {},
              stripeRequestOptions,
            ),
          catch: unknown,
        });
        const period = yield* Effect.try({
          try: () => verifySourceSubscription(subscription!, state),
          catch: unknown,
        });
        const ownerInvoiceId = state.owner.upgradeInvoiceId;
        if (
          ownerInvoiceId &&
          (state.owner.accountId !== destination.accountId ||
            state.owner.livemode !== destination.livemode)
        )
          return yield* Effect.fail(unknown());
        const candidates = [
          ...new Set(
            [ownerInvoiceId, resourceId(subscription.latest_invoice)].filter((id): id is string =>
              Boolean(id),
            ),
          ),
        ];
        const matches: string[] = [];
        for (const id of candidates) {
          const invoice = yield* Effect.tryPromise({
            try: () => stripe.invoices.retrieve(id, {}, stripeRequestOptions),
            catch: unknown,
          });
          if (
            invoice.id !== id ||
            resourceId(invoice.customer) !== state.association.stripeCustomerId ||
            invoice.livemode !== destination.livemode ||
            resourceId(invoice.parent?.subscription_details?.subscription) !==
              state.operation.sourceSubscriptionId
          )
            continue;
          const lines = yield* readInvoiceLines(stripe, id, invoice).pipe(Effect.mapError(unknown));
          const matching = lines.filter(
            (line) =>
              line.invoice === id &&
              line.livemode === destination.livemode &&
              line.quantity === 1 &&
              line.parent?.type === "subscription_item_details" &&
              resourceId(line.parent.subscription_item_details?.subscription) ===
                state.operation.sourceSubscriptionId &&
              resourceId(line.parent.subscription_item_details?.subscription_item) ===
                state.applied.subscriptionItemId &&
              resourceId(line.pricing?.price_details?.price) === state.applied.priceId &&
              line.period.end === period.boundary &&
              line.period.start >= period.periodStartsAt &&
              line.period.start < period.boundary &&
              (line.parent.subscription_item_details?.proration
                ? ownerInvoiceId === id
                : line.period.start === period.periodStartsAt),
          );
          if (matching.length > 1) return yield* Effect.fail(unknown());
          if (matching.length === 1) {
            matches.push(id);
            sourceInvoice = invoice;
            // The accepted source upgrade wins over a later mutable invoice pointer.
            if (id === ownerInvoiceId) break;
          }
        }
        if (matches.length !== 1) return yield* Effect.fail(unknown());
        prepared = { ...period, invoiceId: matches[0]! };
      }
      if (!prepared.invoiceId || state.operation.upgradeInvoiceId)
        return yield* Effect.fail(unknown());
      const invoice =
        sourceInvoice ??
        (yield* Effect.tryPromise({
          try: () => stripe.invoices.retrieve(prepared.invoiceId!, {}, stripeRequestOptions),
          catch: unknown,
        }));
      sourceInvoice = undefined;
      const sourcePayment = yield* sourcePaymentRequirement(
        invoice,
        state,
        destination.livemode,
        prepared,
      );
      if (!sourcePayment) {
        subscription ??= yield* Effect.tryPromise({
          try: () =>
            stripe.subscriptions.retrieve(
              state.operation.sourceSubscriptionId!,
              {},
              stripeRequestOptions,
            ),
          catch: unknown,
        });
        yield* Effect.try({
          try: () => verifySourceSubscription(subscription!, state),
          catch: unknown,
        });
      }
      const before = state;
      const admission = yield* transaction(options, (tx) =>
        Effect.gen(function* () {
          const current = yield* readUpgradeNativeCapture(tx, options, operationId);
          // A competing caller can already have accepted this step. Reload its
          // progress; never apply old GET facts to a later request or a skip.
          if (
            current.operation.outcome !== "unresolved" ||
            current.operation.clearancePhase !== before.operation.clearancePhase ||
            !Equal.equals(current.prepared, before.prepared)
          )
            return { state: current, request: undefined, created: false, payment: undefined };
          yield* checkUpgradeCapture(tx, options, before, current);
          yield* Effect.try({
            try: () => assertOperationScope(current.operation, destination),
            catch: unknown,
          });
          const preparationFields = current.prepared
            ? {}
            : {
                preparedSourceInvoiceId: prepared.invoiceId!,
                preparedSourcePeriodStartsAt: stripeDate(prepared.periodStartsAt),
                preparedSourcePeriodEndsAt: stripeDate(prepared.boundary),
                preparedSourceBillingCycleAnchorAt: stripeDate(prepared.billingCycleAnchor),
              };
          if (sourcePayment) {
            if (current.request)
              return { state: current, request: undefined, created: false, payment: undefined };
            if (!current.prepared)
              yield* tx.update(
                options.tables.synza_stripe_subscription,
                current.operation.stripeId,
                preparationFields,
              );
            return {
              state: {
                ...current,
                prepared,
                operation: { ...current.operation, ...preparationFields },
              },
              request: undefined,
              created: false,
              payment: sourcePayment,
            };
          }
          let phase: PaidClearancePhase | undefined = !clearanceReached(
            current.operation,
            "scheduleReleased",
          )
            ? "scheduleReleased"
            : !clearanceReached(current.operation, "cancellationCleared")
              ? "cancellationCleared"
              : !clearanceReached(current.operation, "cardCollectionConfigured")
                ? "cardCollectionConfigured"
                : undefined;
          if (
            (clearanceReached(current.operation, "scheduleReleased") &&
              subscription!.schedule !== null) ||
            (clearanceReached(current.operation, "cancellationCleared") &&
              (subscription!.cancel_at_period_end || subscription!.cancel_at !== null)) ||
            (clearanceReached(current.operation, "cardCollectionConfigured") &&
              !hasCardCollection(subscription!))
          )
            return yield* Effect.fail(conflict());
          const scheduleId =
            current.request?.step === "releaseSchedule"
              ? current.request.targetResourceId
              : (resourceId(subscription!.schedule) ?? undefined);
          if (!current.request) {
            if (phase === "scheduleReleased" && !scheduleId) phase = "cancellationCleared";
            if (
              phase === "cancellationCleared" &&
              !subscription!.cancel_at_period_end &&
              subscription!.cancel_at === null
            )
              phase = "cardCollectionConfigured";
            if (phase === "cardCollectionConfigured" && hasCardCollection(subscription!))
              phase = undefined;
          }
          const step =
            phase === "scheduleReleased"
              ? "releaseSchedule"
              : phase === "cancellationCleared"
                ? "clearCancellation"
                : phase === "cardCollectionConfigured"
                  ? "configureCardCollection"
                  : "upgrade";
          if (current.request) {
            if (
              current.request.step !== step ||
              (step === "releaseSchedule" && current.request.targetResourceId !== scheduleId)
            )
              return yield* Effect.fail(conflict());
            return {
              state: current,
              request: current.request,
              created: false,
              payment: undefined,
            };
          }
          const fields = {
            ...preparationFields,
            ...clearPurchaseAction,
            pendingKind: step,
            pendingFirstAttemptAt: yield* DateTime.nowAsDate,
            pendingTargetId: step === "releaseSchedule" ? scheduleId! : null,
            clearancePhase:
              step === "releaseSchedule"
                ? current.operation.clearancePhase
                : step === "clearCancellation"
                  ? "scheduleReleased"
                  : step === "configureCardCollection"
                    ? "cancellationCleared"
                    : "cardCollectionConfigured",
          } satisfies Partial<UpgradeCapture["operation"]>;
          const operation = { ...current.operation, ...fields };
          const request = yield* readPurchaseActionIdentity(operation);
          if (!request) return yield* Effect.fail(unknown());
          if (step === "upgrade") {
            const second = Math.floor(request.firstAttemptAt.getTime() / 1000);
            if (second < prepared.periodStartsAt || second >= prepared.boundary)
              return yield* Effect.fail(unknown());
          }
          yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, fields);
          return {
            state: { ...current, prepared, request, operation },
            request,
            created: true,
            payment: undefined,
          };
        }),
      );
      state = admission.state;
      if (admission.payment) return admission.payment;
      paymentAdmittedFromVerifiedSource =
        admission.created && admission.request?.step === "upgrade";
      if (!admission.created) {
        subscription = undefined;
        sourceInvoice = undefined;
      }
      if (!admission.request || admission.request.step === "upgrade") continue;
      const request = admission.request;
      const step = request.step;
      const phase =
        step === "releaseSchedule"
          ? "scheduleReleased"
          : step === "clearCancellation"
            ? "cancellationCleared"
            : "cardCollectionConfigured";
      const scheduleId = step === "releaseSchedule" ? request.targetResourceId : undefined;
      let schedule =
        step === "releaseSchedule"
          ? yield* Effect.tryPromise({
              try: () =>
                stripe.subscriptionSchedules.retrieve(scheduleId!, {}, stripeRequestOptions),
              catch: unknown,
            })
          : undefined;
      const released = schedule?.status === "released";
      const now = yield* DateTime.nowAsDate;
      if (!released && !isWithinStripeRetryWindow(request.firstAttemptAt, now.getTime()))
        return yield* Effect.fail(unknown());
      const client = yield* makeStripeClient(options.apiKey, options.stripeConfig, request);
      if (step === "releaseSchedule") {
        if (!released) {
          if (
            schedule?.status !== "active" ||
            resourceId(schedule.customer) !== state.association.stripeCustomerId ||
            resourceId(schedule.subscription) !== state.operation.sourceSubscriptionId ||
            schedule.livemode !== destination.livemode
          )
            return yield* Effect.fail(unknown());
          schedule = yield* Effect.tryPromise({
            try: () =>
              client.subscriptionSchedules.release(
                scheduleId!,
                { preserve_cancel_date: true },
                {
                  ...stripeRequestOptions,
                  idempotencyKey: request.requestId,
                },
              ),
            catch: unknown,
          });
        }
        yield* Effect.try({
          try: () =>
            verifyScheduleRelease(schedule!, {
              scheduleId: scheduleId!,
              sourceSubscriptionId: state.operation.sourceSubscriptionId!,
              stripeCustomerId: state.association.stripeCustomerId!,
              livemode: destination.livemode,
            }),
          catch: unknown,
        });
      } else {
        const response = yield* Effect.tryPromise({
          try: () =>
            client.subscriptions.update(
              state.operation.sourceSubscriptionId!,
              {
                ...(step === "clearCancellation"
                  ? { cancel_at_period_end: false }
                  : { payment_settings: { payment_method_types: ["card"] } }),
                metadata: transitionMetadata(
                  { operationId, planVersionId: state.target.id },
                  request,
                ),
              },
              { ...stripeRequestOptions, idempotencyKey: request.requestId },
            ),
          catch: unknown,
        });
        yield* Effect.try({
          try: () => {
            verifyCancellationCleared(response, {
              sourceSubscriptionId: state.operation.sourceSubscriptionId!,
              stripeCustomerId: state.association.stripeCustomerId!,
              livemode: destination.livemode,
            });
            if (step === "configureCardCollection" && !hasCardCollection(response)) throw unknown();
          },
          catch: unknown,
        });
      }
      // A cached response proves execution, not present clearance.
      const observed = yield* Effect.tryPromise({
        try: () =>
          stripe.subscriptions.retrieve(
            state.operation.sourceSubscriptionId!,
            {},
            stripeRequestOptions,
          ),
        catch: unknown,
      });
      yield* Effect.try({
        try: () => {
          if (step === "releaseSchedule") verifySourceSubscription(observed, state);
          else verifyClearSource(observed, state);
          if (observed.schedule !== null) throw conflict();
          if (step === "configureCardCollection" && !hasCardCollection(observed)) throw conflict();
        },
        catch: (error) => (error instanceof SynzaError ? error : unknown()),
      });
      const executed = state;
      const accepted = yield* transaction(options, (tx) =>
        Effect.gen(function* () {
          const current = yield* readUpgradeNativeCapture(tx, options, operationId);
          if (
            current.operation.outcome !== "unresolved" ||
            clearanceReached(current.operation, phase!)
          )
            return { state: current, changed: false, subscription: undefined };
          yield* checkUpgradeCapture(tx, options, executed, current);
          if (!current.request || !samePurchaseAction(current.request, request))
            return yield* Effect.fail(conflict());
          let changed = false;
          if (step === "configureCardCollection") {
            yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
              ...clearPurchaseAction,
              clearancePhase: "cardCollectionConfigured",
            });
          } else {
            const cleared = yield* stageUpgradeFutureClearance(tx, options.tables, {
              operationId,
              original: request,
              observation: current.sourceObservation,
              clearance:
                step === "releaseSchedule"
                  ? { kind: "scheduleReleased", scheduleId: scheduleId! }
                  : {
                      kind: "cancellationCleared",
                      subscriptionId: current.operation.sourceSubscriptionId!,
                    },
              ...(schedule
                ? { releaseProof: { schedule, sourcePriceId: current.applied.priceId } }
                : {}),
            });
            changed = cleared.changed;
          }
          return {
            state: yield* readUpgradeNativeCapture(tx, options, operationId),
            changed,
            subscription: observed,
          };
        }),
      );
      state = accepted.state;
      subscription = accepted.subscription;
      sourceInvoice = undefined;
      clearanceChanged ||= accepted.changed;
    }
    if (state.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
    if (state.operation.outcome !== "unresolved") return yield* Effect.fail(conflict());
    const request = yield* requireUpgradeAction(state);
    let acquired: Effect.Success<ReturnType<typeof readSubscriptionObservation>> | undefined;
    if (!state.operation.upgradeInvoiceId) {
      if (!paymentAdmittedFromVerifiedSource)
        acquired = yield* readSubscriptionObservation(
          stripe,
          state.operation.sourceSubscriptionId!,
        );
      const sourceSubscription = paymentAdmittedFromVerifiedSource
        ? subscription!
        : acquired!.subscription;
      const now = yield* DateTime.nowAsDate;
      const unchanged = yield* Effect.result(
        Effect.try({
          try: () => {
            verifyClearSource(sourceSubscription, state);
            if (
              sourceSubscription.status !== "active" ||
              !hasCardCollection(sourceSubscription) ||
              now.getTime() < state.prepared!.periodStartsAt * 1000 ||
              now.getTime() >= state.prepared!.boundary * 1000
            )
              throw unknown();
          },
          catch: unknown,
        }),
      );
      if (
        unchanged._tag === "Success" &&
        isWithinStripeRetryWindow(request.firstAttemptAt, now.getTime())
      ) {
        if (!paymentAdmittedFromVerifiedSource) {
          const invoice = yield* Effect.tryPromise({
            try: () =>
              stripe.invoices.retrieve(state.prepared!.invoiceId!, {}, stripeRequestOptions),
            catch: unknown,
          });
          const sourcePayment = yield* sourcePaymentRequirement(
            invoice,
            state,
            destination.livemode,
          );
          if (sourcePayment) return sourcePayment;
          const before = state;
          state = yield* transaction(options, (tx) =>
            Effect.gen(function* () {
              const current = yield* checkUpgradeCapture(tx, options, before, undefined, true);
              if (current.operation.outcome !== "unresolved") return current;
              if (!current.request || !samePurchaseAction(current.request, request))
                return yield* Effect.fail(conflict());
              return current;
            }),
          );
        }
        if (state.operation.outcome === "accepted")
          return { changed: false, result: acceptedResult };
        if (state.operation.outcome !== "unresolved") return yield* Effect.fail(conflict());
        const client = yield* makeStripeClient(options.apiKey, options.stripeConfig, request);
        const response = yield* Effect.tryPromise({
          try: () =>
            client.subscriptions.update(
              state.operation.sourceSubscriptionId!,
              {
                payment_behavior: "pending_if_incomplete",
                proration_behavior: "always_invoice",
                billing_cycle_anchor: {
                  type:
                    state.sourceVersion.billingInterval === state.target.billingInterval
                      ? "unchanged"
                      : "now",
                },
                proration_date: Math.floor(request.firstAttemptAt.getTime() / 1000),
                items: [
                  {
                    id: state.applied.subscriptionItemId,
                    price: state.targetMapping.stripePriceId!,
                    quantity: 1,
                  },
                ],
                metadata: transitionMetadata(
                  { operationId, planVersionId: state.target.id },
                  request,
                ),
              },
              { ...stripeRequestOptions, idempotencyKey: request.requestId },
            ),
          catch: unknown,
        });
        const invoiceId = resourceId(response.latest_invoice);
        if (
          response.id !== state.operation.sourceSubscriptionId ||
          resourceId(response.customer) !== state.association.stripeCustomerId ||
          response.livemode !== destination.livemode ||
          !invoiceId ||
          invoiceId === state.prepared!.invoiceId
        )
          return yield* Effect.fail(unknown());
        const sent = state;
        state = yield* transaction(options, (tx) =>
          Effect.gen(function* () {
            const current = yield* checkUpgradeCapture(tx, options, sent, undefined, true);
            if (current.operation.outcome !== "unresolved") {
              if (current.operation.upgradeInvoiceId !== invoiceId)
                return yield* Effect.fail(conflict());
              return current;
            }
            if (!current.request || !samePurchaseAction(current.request, request))
              return yield* Effect.fail(conflict());
            const correlation = yield* Effect.try({
              try: () =>
                verifiedPaidRequestCorrelation(current.operation, current.request!, invoiceId),
              catch: unknown,
            });
            yield* tx.update(
              options.tables.synza_stripe_subscription,
              current.operation.stripeId,
              correlation,
            );
            return {
              ...current,
              request: { ...current.request, observedResourceId: invoiceId },
              operation: { ...current.operation, ...correlation },
            };
          }),
        );
        // A cached mutation response does not prove current applied target terms.
        acquired = undefined;
      }
    }
    if (state.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
    const verified = yield* verifyUpgrade(options, state, stripe, destination, undefined, acquired);
    const accepted = yield* transaction(options, (tx) =>
      stageVerifiedUpgrade(tx, options, state, verified),
    );
    if (accepted.result === undefined)
      return yield* Effect.fail(
        new SynzaError({
          code: "CONFLICT",
          message: "The original upgrade closed without settlement.",
        }),
      );
    return { changed: accepted.changed, result: accepted.result };
  }).pipe(
    Effect.map((outcome) => ({ ...outcome, changed: outcome.changed || clearanceChanged })),
    // @lat: [[appEvents#Dispatch and failures]]
    // Cleanup remains accepted after failed payment. Notify only after the
    // required upgrade continuation has finished or failed.
    Effect.onError(() =>
      clearanceChanged
        ? notifySubscriptionChange(
            { ...options, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
            captured.customer.customerId,
          )
        : Effect.void,
    ),
  );
});

const findOriginalInvoice = Effect.fnUntraced(function* (
  options: Options,
  stripe: Stripe,
  state: UpgradeCapture,
  scope: { readonly accountId: string; readonly livemode: boolean },
  observation?: UpgradeObservation,
  acquired?: Effect.Success<ReturnType<typeof readSubscriptionObservation>>,
) {
  const request = yield* requireUpgradeAction(state);
  const retained = state.operation.upgradeInvoiceId;
  if (retained) {
    if (observation?.invoiceId && observation.invoiceId !== retained)
      return yield* Effect.fail(unknown());
    return { invoiceId: retained, discovered: undefined };
  }
  const observed =
    acquired ?? (yield* readSubscriptionObservation(stripe, state.operation.sourceSubscriptionId!));
  const candidates = [
    ...new Set(
      [observation?.invoiceId, resourceId(observed?.subscription.latest_invoice)].filter(
        (id): id is string => Boolean(id),
      ),
    ),
  ];
  const matches: Array<{
    invoiceId: string;
    discovered: {
      observed: typeof observed;
      invoice: Stripe.Invoice;
      invoiceRevision: Effect.Success<ReturnType<typeof readInvoiceRevision>>;
    };
  }> = [];
  for (const id of candidates) {
    const invoiceRevision = yield* transaction(options, (tx) =>
      readInvoiceRevision(tx, options.tables, id, scope),
    );
    const invoice = yield* Effect.tryPromise({
      try: () => stripe.invoices.retrieve(id, {}, stripeRequestOptions),
      catch: unknown,
    });
    const metadata = invoice.parent?.subscription_details?.metadata;
    const signedOriginal =
      observation?.invoiceId === id && observation.requestKey === request.requestId;
    if (
      invoice.id === id &&
      invoice.billing_reason === "subscription_update" &&
      (signedOriginal ||
        (metadata?.synza_operation_id === state.operation.id &&
          metadata.synza_request_id === request.requestId &&
          metadata.synza_plan_version_id === state.target.id))
    )
      matches.push({ invoiceId: id, discovered: { observed, invoice, invoiceRevision } });
  }
  if (matches.length !== 1) return yield* Effect.fail(unknown());
  return matches[0]!;
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// One verifier serves host continuation and notifications. It performs no writes.
const verifyUpgrade = Effect.fnUntraced(function* (
  options: Options,
  state: UpgradeCapture,
  stripe: Stripe,
  destination: Effect.Success<ReturnType<typeof stripeDestination>>,
  observation?: UpgradeObservation,
  acquired?: Effect.Success<ReturnType<typeof readSubscriptionObservation>>,
) {
  const request = yield* requireUpgradeAction(state);
  const operationId = state.operation.id;
  if (`${request.accountId}:${request.livemode}` !== destination.scope)
    return yield* Effect.fail(unknown());
  const originalInvoice = yield* findOriginalInvoice(
    options,
    stripe,
    state,
    destination,
    observation,
    acquired,
  );
  const { invoiceId, discovered } = originalInvoice;
  const expectedInvoiceRevision = discovered
    ? discovered.invoiceRevision
    : yield* transaction(options, (tx) =>
        readInvoiceRevision(tx, options.tables, invoiceId, destination),
      );
  const invoice = discovered
    ? discovered.invoice
    : yield* Effect.tryPromise({
        try: () => stripe.invoices.retrieve(invoiceId, {}, stripeRequestOptions),
        catch: unknown,
      });
  if (
    invoice.id !== invoiceId ||
    resourceId(invoice.customer) !== state.association.stripeCustomerId ||
    invoice.livemode !== destination.livemode ||
    invoice.currency !== state.target.currency ||
    invoice.billing_reason !== "subscription_update" ||
    invoice.parent?.type !== "subscription_details" ||
    resourceId(invoice.parent?.subscription_details?.subscription) !==
      state.operation.sourceSubscriptionId
  )
    return yield* Effect.fail(unknown());
  const continuation = () =>
    invoiceContinuation(invoice, {
      invoiceId,
      stripeCustomerId: state.association.stripeCustomerId!,
      subscriptionId: state.operation.sourceSubscriptionId!,
      livemode: destination.livemode,
    });
  const context = state.prepared!;
  const now = yield* DateTime.nowAsDate;
  const { subscription, items } =
    discovered?.observed ??
    acquired ??
    (yield* readSubscriptionObservation(stripe, state.operation.sourceSubscriptionId!));
  const sourceItem = items[0];
  if (items.length !== 1 || !sourceItem?.price) return yield* Effect.fail(unknown());
  if (
    subscription.id !== state.operation.sourceSubscriptionId ||
    resourceId(subscription.customer) !== state.association.stripeCustomerId ||
    subscription.livemode !== destination.livemode ||
    subscription.currency !== state.target.currency ||
    subscription.collection_method !== "charge_automatically" ||
    subscription.pause_collection !== null ||
    subscription.trial_end !== null
  )
    return yield* Effect.fail(unknown());
  let closedWithoutActivation = false;
  if (
    invoice.status === "void" &&
    subscription.pending_update === null &&
    sourceItem?.id === state.applied.subscriptionItemId &&
    sourceItem.quantity === 1 &&
    Number.isSafeInteger(sourceItem.current_period_start) &&
    sourceItem.current_period_start >= 0 &&
    Number.isSafeInteger(sourceItem.current_period_end) &&
    sourceItem.current_period_end > sourceItem.current_period_start &&
    sourceItem.price.id === state.sourceMapping.stripePriceId &&
    subscription.billing_cycle_anchor === context.billingCycleAnchor
  ) {
    const allocations = yield* completeListEffect(() =>
      stripe.invoicePayments.list({ invoice: invoiceId, limit: 100 }, stripeRequestOptions),
    ).pipe(Effect.mapError(unknown));
    closedWithoutActivation =
      Number.isSafeInteger(invoice.status_transitions.voided_at) &&
      invoice.status_transitions.voided_at! >= 0 &&
      invoice.status_transitions.voided_at! * 1000 <= now.getTime() &&
      allocations.every(
        (value) =>
          resourceId(value.invoice) === invoiceId &&
          value.livemode === destination.livemode &&
          value.currency === state.target.currency &&
          (value.status === "canceled" || value.status === "paid"),
      );
  }
  const verified = closedWithoutActivation
    ? undefined
    : yield* invoiceEvidence(stripe, state, invoiceId, invoice);
  const terms = state.target;
  if (
    terms.amountMinor === null ||
    !terms.currency ||
    !terms.billingInterval ||
    !terms.taxTreatment
  )
    return yield* Effect.fail(unknown());
  const taxTreatment = verified
    ? yield* readPriceTaxTreatment(stripe, sourceItem.price, terms.currency)
    : undefined;
  const paidTerms = {
    productId: state.targetMapping.stripeProductId!,
    amountMinor: terms.amountMinor,
    currency: terms.currency,
    interval: terms.billingInterval,
    taxTreatment: terms.taxTreatment,
  };
  const applied = verified
    ? yield* Effect.try({
        try: () =>
          verifyAppliedSubscriptionTerms({
            subscription,
            items,
            taxTreatment: taxTreatment!,
            subscriptionId: state.operation.sourceSubscriptionId!,
            subscriptionItemId: state.applied.subscriptionItemId,
            stripeCustomerId: state.association.stripeCustomerId!,
            livemode: destination.livemode,
            operationId,
            planVersionId: terms.id,
            priceId: state.targetMapping.stripePriceId!,
            terms: paidTerms,
            billingCycleAnchor:
              state.sourceVersion.billingInterval === state.target.billingInterval
                ? context.billingCycleAnchor
                : verified.periodStartsAt,
            now,
          }),
        catch: unknown,
      })
    : undefined;
  let pendingResult: SubscribeResult | undefined;
  if (!closedWithoutActivation && (!verified || !applied)) {
    pendingResult = (yield* continuation()).result;
  }
  if (
    applied &&
    (Date.parse(applied.periodStartsAt) / 1000 !== verified!.periodStartsAt ||
      Date.parse(applied.periodEndsAt) / 1000 !== verified!.periodEndsAt)
  )
    return yield* Effect.fail(unknown());
  return {
    invoiceObservation: { invoice, expectedRevision: expectedInvoiceRevision },
    invoiceId,
    destination,
    verifiedAt: now,
    pendingResult,
    closedWithoutActivation,
    paid: verified,
    applied,
  };
});

// @lat: [[subscriptions#Accepted access]], [[stripeExecution#Completion and recovery]]
// The caller owns the transaction and receipt. Core completion owns fresh
// eligibility and allowances; Stripe fences its original action and provider facts.
const stageVerifiedUpgrade = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: Options,
  capture: UpgradeCapture,
  verified: Effect.Success<ReturnType<typeof verifyUpgrade>>,
) {
  const { invoiceId, pendingResult, closedWithoutActivation } = verified;
  const operationId = capture.operation.id;
  const current = yield* checkUpgradeCapture(tx, options, capture, undefined, true);
  if (current.operation.outcome === "accepted")
    return { changed: false, result: acceptedResult, invoiceProjectionWritten: false };
  if (current.operation.outcome === "closedWithoutActivation")
    return { changed: false, result: undefined, invoiceProjectionWritten: false };
  if (!current.request || !capture.request || !samePurchaseAction(current.request, capture.request))
    return yield* Effect.fail(conflict());
  const at = yield* DateTime.nowAsDate;
  const currentRequest = current.request;
  const correlation = yield* Effect.try({
    try: () => verifiedPaidRequestCorrelation(current.operation, currentRequest, invoiceId),
    catch: unknown,
  });
  if (pendingResult || closedWithoutActivation) {
    const revision = yield* readInvoiceRevision(
      tx,
      options.tables,
      invoiceId,
      verified.destination,
    );
    if (!Equal.equals(revision, verified.invoiceObservation.expectedRevision))
      return yield* Effect.fail(conflict());
  }
  if (pendingResult) {
    // Accept correlation, not access. Payment and current applied terms remain
    // separate gates even when the original request is identified.
    if (current.request.observedResourceId !== invoiceId)
      yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
        ...correlation,
      });
    return { changed: false, result: pendingResult, invoiceProjectionWritten: false };
  }
  if (closedWithoutActivation) {
    yield* completePurchase(tx, options.tables, operationId, {
      now: at,
      providerFacts: makePurchaseFacts(options.tables),
      evidence: {
        kind: "closed",
        customerRowId: current.customer.id,
        planVersionId: current.target.id,
        sourceAssignmentId: current.source.id,
        verifiedAt: verified.verifiedAt,
        reason: "UPGRADE_CLOSED_WITHOUT_ACTIVATION",
      },
    });
    yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
      ...correlation,
      ...clearPurchaseAction,
      clearancePhase: null,
    });
    return { changed: false, result: undefined, invoiceProjectionWritten: false };
  }
  const { applied, paid, destination } = verified;
  if (!applied || !paid || applied.status !== "active") return yield* Effect.fail(unknown());
  const completion = yield* completePurchase(tx, options.tables, operationId, {
    now: at,
    providerFacts: makePurchaseFacts(options.tables),
    evidence: {
      kind: "paidService",
      originalUpgrade: true,
      customerRowId: current.customer.id,
      planVersionId: current.target.id,
      sourceAssignmentId: current.source.id,
      verifiedAt: verified.verifiedAt,
      coverage: {
        startsAt: new Date(applied.periodStartsAt),
        endsAt: new Date(applied.periodEndsAt),
        verifiedAt: verified.verifiedAt,
      },
    },
  });
  const invoiceProjectionWritten = yield* acceptAcquiredInvoiceObservation(
    tx,
    options.tables,
    {
      ...destination,
      stripeCustomerId: current.association.stripeCustomerId!,
      invoiceId: paid.invoice.id,
      type: "invoice.paid",
    },
    { invoice: paid.invoice, expectedRevision: verified.invoiceObservation.expectedRevision },
    "subscriptionAcceptance",
  );
  yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
    ...correlation,
    subscriptionId: current.operation.sourceSubscriptionId,
    ...clearPurchaseAction,
    clearancePhase: null,
    currentPeriodStartAt: new Date(applied.periodStartsAt),
    currentPeriodEndAt: new Date(applied.periodEndsAt),
    observationRevision: crypto.randomUUID(),
    appliedSubscriptionItemId: applied.appliedTerms.subscriptionItemId,
    status: "active",
    cancelAtPeriodEnd: applied.cancelAtPeriodEnd,
    subscriptionScheduleId: applied.subscriptionScheduleId,
  });
  return { changed: completion.changed, result: acceptedResult, invoiceProjectionWritten };
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Both delivery families recover the same original upgrade. A receipt never
// authorizes another provider update or restoration of cleared future intent.
export const consumeUpgradeNotification = Effect.fnUntraced(function* (
  options: Options & {
    readonly tables: PaidPurchaseTables & WebhookTables & SubscriptionReadTables;
    readonly on?: SubscriptionCallbacks | undefined;
  },
  claim: { readonly eventRowId: string; readonly claimId: string },
  input: Extract<WebhookProcessingInput, { kind: "upgrade" }>,
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const binding = yield* transaction(options, (tx) =>
    readUpgradeNotificationBinding(tx, options, input),
  );
  if (!binding) {
    if (input.invoiceId === null) return yield* Effect.fail(unknown());
    return yield* completeInvoiceObservation(
      options,
      claim,
      { ...input, invoiceId: input.invoiceId },
      (tx) =>
        Effect.gen(function* () {
          if (yield* readUpgradeNotificationBinding(tx, options, input))
            return yield* Effect.fail(
              new SynzaError({
                code: "CONFLICT",
                message: "Invoice reconciliation applicability changed.",
              }),
            );
        }),
    );
  }
  const removalId = binding.customer.removalId;
  const capture =
    binding.operation.outcome === "accepted" ||
    binding.operation.outcome === "closedWithoutActivation"
      ? undefined
      : yield* transaction(options, (tx) => readUpgradeCapture(tx, options, binding.operation.id));
  let prepared: Effect.Success<ReturnType<typeof verifyUpgrade>> | undefined;
  if (capture) {
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
      Effect.mapError(unknown),
    );
    prepared = yield* verifyUpgrade(options, capture, stripe, destination, input);
  }
  const observation =
    input.invoiceId !== null && !prepared
      ? yield* prepareInvoiceObservation(options, { ...input, invoiceId: input.invoiceId })
      : undefined;
  const accepted = yield* billingTransaction(options.db, (tx) =>
    acceptWebhookClaim(tx, options.tables, claim, input, (tx) =>
      Effect.gen(function* () {
        const current = yield* readUpgradeNotificationBinding(tx, options, input);
        if (
          !current ||
          current.operation.id !== binding.operation.id ||
          current.customer.id !== binding.customer.id ||
          current.customer.removalId !== removalId
        )
          return yield* Effect.fail(unknown());
        const accepted =
          prepared && capture
            ? yield* stageVerifiedUpgrade(tx, options, capture, prepared)
            : undefined;
        if (prepared && accepted && !accepted.invoiceProjectionWritten && input.invoiceId !== null)
          yield* acceptAcquiredInvoiceObservation(
            tx,
            options.tables,
            { ...input, invoiceId: input.invoiceId },
            prepared.invoiceObservation,
            "subscriptionAcceptance",
          );
        const result = { changed: accepted?.changed ?? false };
        return observation ? yield* observation.accept(tx, Effect.succeed(result)) : result;
      }),
    ),
  ).pipe(
    Effect.map(Option.getOrElse(() => ({ changed: false }))),
    Effect.mapError(webhookCompletionError),
  );
  if (accepted.changed)
    yield* notifySubscriptionChange(
      { ...options, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
      binding.customer.customerId,
    );
  return accepted;
}, retryInvoiceObservation);
