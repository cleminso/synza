import { DateTime, Effect, Equal } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { CustomerError } from "synza/customer";
import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  type SubscribeResult,
  PurchaseError,
  notifySubscriptionChange,
  type SubscriptionCallbacks,
} from "synza/subscription";

import {
  completeInvoiceObservation,
  prepareInvoiceObservation,
  retryInvoiceObservation,
} from "#invoices/observations.ts";
import { readInvoiceRevision, writeInvoiceProjection } from "#invoices/projection.ts";
import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { completeListEffect, resourceId } from "#provider/resources.ts";
import { stripeDestination } from "#provider/scope.ts";
import {
  continuePaidTransition,
  sendPaidTransitionRequest,
} from "#purchases/changeFutureProvider.ts";
import type { PurchaseExecutionConfig } from "#purchases/execution.ts";
import { checkoutPageUrl } from "#purchases/paidStartState.ts";
import { decodeUpgradeRequest, type PaidTransitionStore } from "#purchases/requests.ts";
import { type PurchaseRequest as RequestStep } from "#purchases/requests.ts";
import { readPreparedSource, type PreparedSource } from "#purchases/sourceFacts.ts";
import {
  makeObservedPaidTransitionStore,
  preparePaidPurchase,
  readPaidPurchase,
  type PaidPurchaseTables,
} from "#purchases/sourceState.ts";
import {
  samePendingInputs,
  retireAcceptedAction,
  verifiedPaidRequestCorrelation,
} from "#purchases/state.ts";
import {
  readPurchaseSource,
  readPurchaseOperations,
  readPreparedPurchaseSource,
  clearanceReached,
  type PurchaseOperation,
} from "#purchases/state.ts";
import {
  readPaidPurchaseTransition,
  readUpgradeNotificationBinding,
} from "#purchases/upgradeBinding.ts";
import { verifyUpgradeInvoice } from "#purchases/upgradeSettlement.ts";
import {
  readAssignmentObservation,
  checkAssignmentObservation,
} from "#subscriptions/observations.ts";
import { makeSubscriptionRead, type SubscriptionReadTables } from "#subscriptions/read.ts";
import { webhookCompletionError, type WebhookProcessingFailure } from "#webhooks/inbox.ts";
import { markWebhookProcessed, readWebhookClaim, type WebhookTables } from "#webhooks/inbox.ts";
import { sameWebhookProcessingInput } from "#webhooks/input.ts";

import { verifyAppliedSubscriptionTerms } from "./appliedTerms.ts";
import { completePurchase, purchaseCompletionStore } from "./state.ts";

type Options = PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables };
export type UpgradeObservation = {
  readonly invoiceId: string | null;
  readonly requestKey: string | null;
};
const acceptedResult = {
  status: "accepted",
  paymentUrl: null,
  requiredAction: null,
} satisfies SubscribeResult;
const unknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "The original upgrade requires verification.",
  });
const conflict = () =>
  new SynzaError({ code: "CONFLICT", message: "Upgrade ownership or eligibility changed." });
const transaction = <A, E>(options: Options, body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
  billingTransaction(options.db, body).pipe(Effect.mapError(publicBillingError));
const samePreparedSource = (left: PreparedSource, right: PreparedSource) =>
  left.operationId === right.operationId &&
  left.itemId === right.itemId &&
  left.priceId === right.priceId &&
  left.invoiceId === right.invoiceId &&
  left.periodStartsAt === right.periodStartsAt &&
  left.boundary === right.boundary &&
  left.billingCycleAnchor === right.billingCycleAnchor;
const readUpgrade = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: Options,
  operationId: string,
) {
  const { tables } = options;
  const operations = yield* readPurchaseOperations(tx, tables, { id: operationId });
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
    tables.synza_subscriptions.where({ customerId: operation.customerId }),
  );
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  const versions = yield* tx.all(tables.synza_products);
  const sourceVersion = versions.find((row) => row.id === source?.planVersionId);
  const target = versions.find((row) => row.id === operation.planVersionId);
  const associations = yield* tx.all(
    tables.synza_stripe_customer.where({ customerId: operation.customerId }),
  );
  const association = associations[0];
  const sourceMappings = source
    ? yield* tx.all(tables.synza_stripe_product.where({ planVersionId: source.planVersionId }))
    : [];
  const targetMappings = yield* tx.all(
    tables.synza_stripe_product.where({ planVersionId: operation.planVersionId }),
  );
  const sourceMapping = sourceMappings[0];
  const targetMapping = targetMappings[0];
  if (
    customers.length !== 1 ||
    !customer ||
    !source ||
    !sourceVersion ||
    !target ||
    sourceVersion.amountMinor === null ||
    target.amountMinor === null ||
    sourceVersion.currency !== target.currency ||
    (sourceVersion.billingInterval !== "month" && sourceVersion.billingInterval !== "year") ||
    sourceVersion.amountMinor >= target.amountMinor ||
    sourceVersion.groupId === null ||
    sourceVersion.groupId !== target.groupId ||
    operation.requestedTransition !== "selectPlan" ||
    associations.length !== 1 ||
    !association?.stripeCustomerId ||
    sourceMappings.length !== 1 ||
    targetMappings.length !== 1 ||
    !sourceMapping?.stripePriceId ||
    !sourceMapping.stripeProductId ||
    !targetMapping?.stripePriceId ||
    !targetMapping.stripeProductId ||
    !sourceMapping.publicationScope ||
    sourceMapping.publicationScope !== targetMapping.publicationScope
  )
    return yield* Effect.fail(unknown());
  const { kind, action } = yield* readPaidPurchaseTransition(operation, sourceVersion, target);
  if (operation.outcome === "unresolved" && kind !== "upgrade")
    return yield* Effect.fail(unknown());
  const sourceBinding = yield* readPurchaseSource(tx, tables, operation);
  return {
    operation,
    customer,
    source,
    sourceVersion,
    target,
    association,
    sourceMapping,
    targetMapping,
    request: action?.step === "upgrade" ? action : undefined,
    sourceBinding,
  };
});
type State = Effect.Success<ReturnType<typeof readUpgrade>>;

const decodeUpgrade = Effect.fnUntraced(function* (state: State) {
  const request = state.request;
  if (
    !request ||
    typeof request.livemode !== "boolean" ||
    typeof request.accountId !== "string" ||
    !request.firstAttemptAt ||
    `${request.accountId}:${request.livemode}` !== state.sourceMapping.publicationScope
  )
    return yield* Effect.fail(unknown());
  const period = yield* Effect.try({
    try: () => readPreparedSource(state.operation, true),
    catch: unknown,
  });
  const context = {
    ...period,
    operationId: state.sourceBinding.owner.id,
    itemId: state.sourceBinding.applied.subscriptionItemId,
    priceId: state.sourceBinding.applied.priceId,
  };
  const item = { id: context.itemId, price: state.targetMapping.stripePriceId! };
  const prorationDate =
    state.operation.pendingKind === "upgrade"
      ? Math.floor(request.firstAttemptAt.getTime() / 1000)
      : null;
  if (prorationDate === null) return yield* Effect.fail(unknown());
  return { request, context, prorationDate, item };
});

const invoiceEvidence = Effect.fnUntraced(function* (
  stripe: Stripe,
  state: State,
  original: Effect.Success<ReturnType<typeof decodeUpgrade>>,
  invoiceId: string,
  invoice: Stripe.Invoice,
) {
  const { context, prorationDate, item } = original;
  const currency = state.target.currency;
  if (!currency) return yield* Effect.fail(unknown());
  return yield* verifyUpgradeInvoice({
    stripe,
    invoiceId,
    invoice,
    operationId: state.operation.id,
    stripeCustomerId: state.association.stripeCustomerId!,
    subscriptionId: state.operation.sourceSubscriptionId!,
    livemode: original.request.livemode!,
    subscriptionItemId: item.id,
    targetPriceId: item.price,
    targetProductId: state.targetMapping.stripeProductId!,
    currency,
    prorationDate,
    periodStartsAt: context.periodStartsAt,
    periodEndsAt: context.boundary,
    resetBillingPeriod: state.sourceVersion.billingInterval !== state.target.billingInterval,
    now: yield* DateTime.nowAsDate,
  });
});

// @lat: [[subscriptions#Immediate upgrade charges]]
// Verify the source obligation before cleanup can remove future intent or
// before Stripe can credit unused source service.
const verifySourcePayment = Effect.fnUntraced(function* (
  stripe: Stripe,
  captured: Effect.Success<ReturnType<typeof readPaidPurchase>>,
  destination: { readonly accountId: string; readonly livemode: boolean },
) {
  if (captured.kind !== "upgrade") return yield* Effect.fail(unknown());
  if (!captured.fact.invoiceId) return yield* Effect.fail(unknown());
  const invoice = yield* Effect.tryPromise({
    try: () => stripe.invoices.retrieve(captured.fact.invoiceId!, {}, stripeRequestOptions),
    catch: unknown,
  });
  if (
    invoice.id !== captured.fact.invoiceId ||
    invoice.livemode !== destination.livemode ||
    resourceId(invoice.customer) !== captured.stripeCustomerId ||
    resourceId(invoice.parent?.subscription_details?.subscription) !==
      captured.operation.sourceSubscriptionId ||
    invoice.status !== "paid"
  )
    return yield* Effect.fail(unknown());
});

const sendStep = Effect.fnUntraced(function* (
  options: Options,
  store: PaidTransitionStore,
  request: RequestStep,
  subscriptionId: string,
  operation: PurchaseOperation,
) {
  if (request.step === "upgrade") {
    yield* decodeUpgradeRequest(request, operation);
  }
  return yield* sendPaidTransitionRequest(options, store, request, (stripe) =>
    Effect.tryPromise({
      try: () =>
        stripe.subscriptions.update(subscriptionId, request.parameters, {
          ...stripeRequestOptions,
          idempotencyKey: request.requestId,
        }),
      catch: unknown,
    }),
  );
});

const configureCardCollection = Effect.fnUntraced(function* (
  options: Options,
  state: State,
  store: PaidTransitionStore,
  subscription: Stripe.Subscription,
) {
  const checkpoint = yield* store.read();
  const action = checkpoint.request;
  const retained = action?.step === "configureCardCollection" ? action : undefined;
  const methods = subscription.payment_settings?.payment_method_types;
  if (!retained && methods?.length === 1 && methods[0] === "card") {
    yield* store.advanceClearance("cardCollectionConfigured");
    return subscription;
  }
  if (clearanceReached(checkpoint.operation, "cardCollectionConfigured"))
    return yield* Effect.fail(unknown());
  const prepared = yield* store.prepare({
    kind: "configureCardCollection",
    targetResourceId: subscription.id,
  });
  // @lat: [[stripeExecution#Completion and recovery]]
  // State-only recovery cannot race a sender that can still change collection.
  const stoppedAt = prepared.request.senderRevision;
  if (!prepared.send && !stoppedAt) return yield* Effect.fail(unknown());
  const request = prepared.send ? prepared.request : yield* store.claimRetry(prepared.request);
  if (!request) return yield* Effect.fail(unknown());
  const observed = yield* sendStep(options, store, request, subscription.id, state.operation);
  if (
    observed.id !== subscription.id ||
    resourceId(observed.customer) !== state.association.stripeCustomerId ||
    observed.livemode !== prepared.request.livemode ||
    observed.collection_method !== "charge_automatically" ||
    observed.status === "canceled" ||
    observed.schedule !== null ||
    observed.cancel_at_period_end ||
    observed.cancel_at !== null ||
    observed.pending_update !== null ||
    observed.pause_collection !== null ||
    observed.trial_end !== null ||
    observed.payment_settings?.payment_method_types?.length !== 1 ||
    observed.payment_settings.payment_method_types[0] !== "card"
  )
    return yield* Effect.fail(unknown());
  yield* store.confirm(prepared.request, observed.id);
  return observed;
});

// @lat: [[stripe#Subscription operations]]
// Only host continuation executes the original upgrade request. Recovery never
// creates another invoice merely because payment or its response is missing.
export const continueUpgradePurchase = Effect.fnUntraced(function* (
  options: Options,
  operationId: string,
): Effect.fn.Return<{ readonly changed: boolean; readonly result: SubscribeResult }, SynzaError> {
  const { state, sourceObservation } = yield* transaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readUpgrade(tx, options, operationId);
      const sourceObservation = yield* readAssignmentObservation(tx, options.tables, {
        customerId: state.customer.id,
        assignmentId: state.source.id,
        planVersionId: state.source.planVersionId,
        subscriptionId: state.operation.sourceSubscriptionId!,
      });
      return { state, sourceObservation };
    }),
  );
  if (state.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
  if (state.operation.outcome !== "unresolved" || state.customer.removalId !== null)
    return yield* Effect.fail(conflict());
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(unknown),
  );
  if (destination.scope !== state.sourceMapping.publicationScope)
    return yield* Effect.fail(unknown());
  const { store, transitionStore } = makeObservedPaidTransitionStore(
    {
      ...options,
      operationId,
      accountId: destination.accountId,
      livemode: destination.livemode,
    },
    sourceObservation,
  );
  if (!state.request) {
    const captured = yield* preparePaidPurchase(options, stripe, operationId);
    if (captured.kind !== "upgrade") return yield* Effect.fail(unknown());
    yield* verifySourcePayment(stripe, captured, destination);
    const cleaned = yield* continuePaidTransition(
      { ...options, stripe, store: transitionStore },
      {
        kind: "upgrade",
        operationId,
        planVersionId: state.target.id,
        accountId: destination.accountId,
        livemode: destination.livemode,
        stripeCustomerId: captured.stripeCustomerId,
        sourceSubscriptionId: captured.operation.sourceSubscriptionId!,
        sourceItemId: captured.fact.itemId,
        sourcePriceId: captured.fact.priceId,
        boundary: captured.fact.boundary,
      },
    );
    const subscription = yield* configureCardCollection(
      options,
      state,
      store,
      cleaned.subscription,
    );
    const item = subscription.items.data[0];
    const now = yield* DateTime.nowAsDate;
    if (
      !item ||
      subscription.items.has_more ||
      subscription.items.data.length !== 1 ||
      item.id !== captured.fact.itemId ||
      item.price.id !== captured.fact.priceId ||
      item.current_period_start !== captured.fact.periodStartsAt ||
      item.current_period_end !== captured.fact.boundary ||
      !Number.isSafeInteger(subscription.billing_cycle_anchor) ||
      subscription.billing_cycle_anchor !== captured.fact.billingCycleAnchor ||
      now.getTime() >= captured.fact.boundary * 1000
    )
      return yield* Effect.fail(unknown());
    const prepared = yield* store.prepare({
      kind: "upgrade",
      targetResourceId: subscription.id,
      priceId: state.targetMapping.stripePriceId!,
    });
    if (prepared.send) {
      const result = yield* sendStep(
        options,
        store,
        prepared.request,
        subscription.id,
        captured.operation,
      );
      const invoiceId = resourceId(result.latest_invoice);
      if (
        result.id !== subscription.id ||
        resourceId(result.customer) !== captured.stripeCustomerId ||
        !invoiceId ||
        invoiceId === captured.fact.invoiceId
      )
        return yield* Effect.fail(unknown());
      // For this step the observed result is the original invoice, not a
      // mutable Subscription latest-invoice pointer on a later read.
      const checkpoint = yield* Effect.result(store.confirm(prepared.request, invoiceId));
      if (checkpoint._tag === "Failure") {
        const current = yield* transaction(options, (tx) => readUpgrade(tx, options, operationId));
        if (
          current.operation.outcome === "accepted" &&
          current.operation.upgradeInvoiceId === invoiceId
        )
          return { changed: false, result: acceptedResult };
        return yield* Effect.fail(checkpoint.failure);
      }
    }
  }
  const prepared = yield* Effect.flatten(bindUpgradeReconciliation(options, operationId));
  const accepted = yield* transaction(options, prepared.accept);
  if (accepted.result === undefined)
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "The original upgrade closed without settlement.",
      }),
    );
  return { changed: accepted.changed, result: accepted.result };
});

const findOriginalInvoice = Effect.fnUntraced(function* (
  options: Options,
  stripe: Stripe,
  state: State,
  original: Effect.Success<ReturnType<typeof decodeUpgrade>>,
  scope: { readonly accountId: string; readonly livemode: boolean },
  observation?: UpgradeObservation,
) {
  const retained = state.operation.upgradeInvoiceId;
  if (retained) {
    if (observation?.invoiceId && observation.invoiceId !== retained)
      return yield* Effect.fail(unknown());
    return retained;
  }
  const subscription = yield* Effect.tryPromise({
    try: () =>
      stripe.subscriptions.retrieve(
        state.operation.sourceSubscriptionId!,
        {},
        stripeRequestOptions,
      ),
    catch: unknown,
  });
  const candidates = [
    ...new Set(
      [observation?.invoiceId, resourceId(subscription.latest_invoice)].filter((id): id is string =>
        Boolean(id),
      ),
    ),
  ];
  const matches: string[] = [];
  for (const id of candidates) {
    yield* transaction(options, (tx) => readInvoiceRevision(tx, options.tables, id, scope));
    const invoice = yield* Effect.tryPromise({
      try: () => stripe.invoices.retrieve(id, {}, stripeRequestOptions),
      catch: unknown,
    });
    const metadata = invoice.parent?.subscription_details?.metadata;
    const signedOriginal =
      observation?.invoiceId === id && observation.requestKey === original.request.requestId;
    if (
      invoice.id === id &&
      invoice.billing_reason === "subscription_update" &&
      (signedOriginal ||
        (metadata?.synza_operation_id === state.operation.id &&
          metadata.synza_request_id === original.request.requestId &&
          metadata.synza_plan_version_id === state.target.id))
    )
      matches.push(id);
  }
  if (matches.length !== 1) return yield* Effect.fail(unknown());
  return matches[0]!;
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Bind local ownership before observation. Deferred read-only recovery supplies
// one database-only acceptance path for both callers.
export const bindUpgradeReconciliation = Effect.fnUntraced(function* (
  options: Options,
  operationId: string,
  observation?: UpgradeObservation,
) {
  const { state, sourceObservation } = yield* transaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readUpgrade(tx, options, operationId);
      const sourceObservation = yield* readAssignmentObservation(tx, options.tables, {
        customerId: state.customer.id,
        assignmentId: state.source.id,
        planVersionId: state.source.planVersionId,
        subscriptionId: state.operation.sourceSubscriptionId!,
      });
      return { state, sourceObservation };
    }),
  );
  if (state.operation.outcome !== "unresolved" || state.operation.resultAssignmentId !== null)
    return yield* Effect.fail(unknown());
  const original = yield* decodeUpgrade(state);
  return Effect.gen(function* () {
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
      Effect.mapError(unknown),
    );
    if (`${original.request.accountId}:${original.request.livemode}` !== destination.scope)
      return yield* Effect.fail(unknown());
    const invoiceId = yield* findOriginalInvoice(
      options,
      stripe,
      state,
      original,
      destination,
      observation,
    );
    const expectedInvoiceRevision = yield* transaction(options, (tx) =>
      readInvoiceRevision(tx, options.tables, invoiceId, destination),
    );
    const invoice = yield* Effect.tryPromise({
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
    const context = original.context;
    const now = yield* DateTime.nowAsDate;
    const { subscription, sourceItem } = yield* Effect.tryPromise({
      try: async () => {
        const subscription = await stripe.subscriptions.retrieve(
          state.operation.sourceSubscriptionId!,
          {},
          stripeRequestOptions,
        );
        // @lat: [[provider#Verification and uncertain outcomes]]
        // SDK response types do not validate provider evidence at runtime.
        if (
          !Array.isArray(subscription.items?.data) ||
          subscription.items.has_more !== false ||
          subscription.items.data.length !== 1
        )
          throw unknown();
        const sourceItem = subscription.items.data[0];
        if (
          !sourceItem ||
          typeof sourceItem !== "object" ||
          !sourceItem.price ||
          typeof sourceItem.price !== "object"
        )
          throw unknown();
        return { subscription, sourceItem };
      },
      catch: unknown,
    });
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
      original.request.senderRevision &&
      subscription.pending_update === null &&
      subscription.items.has_more === false &&
      subscription.items.data.length === 1 &&
      sourceItem?.id === original.item.id &&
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
      : yield* invoiceEvidence(stripe, state, original, invoiceId, invoice);
    const terms = state.target;
    if (
      terms.amountMinor === null ||
      !terms.currency ||
      !terms.billingInterval ||
      !terms.taxTreatment
    )
      return yield* Effect.fail(unknown());
    const applied = verified
      ? yield* verifyAppliedSubscriptionTerms({
          stripe,
          subscriptionId: state.operation.sourceSubscriptionId!,
          subscriptionItemId: original.item.id,
          stripeCustomerId: state.association.stripeCustomerId!,
          livemode: destination.livemode,
          operationId,
          planVersionId: terms.id,
          priceId: original.item.price,
          terms: {
            productId: state.targetMapping.stripeProductId!,
            amountMinor: terms.amountMinor,
            currency: terms.currency,
            interval: terms.billingInterval,
            taxTreatment: terms.taxTreatment,
          },
          billingCycleAnchor:
            state.sourceVersion.billingInterval === state.target.billingInterval
              ? context.billingCycleAnchor
              : verified.periodStartsAt,
          now,
        })
      : undefined;
    let pendingResult: SubscribeResult | undefined;
    if (!closedWithoutActivation && (!verified || !applied)) {
      if (invoice.status === "open" && invoice.amount_remaining > 0) {
        const hostedUrl = checkoutPageUrl(invoice.hosted_invoice_url);
        if (!hostedUrl || !Number.isSafeInteger(invoice.total))
          return yield* Effect.fail(unknown());
        pendingResult = {
          status: "interaction_required",
          paymentUrl: null,
          requiredAction: null,
          invoice: {
            currency: invoice.currency,
            hostedUrl,
            providerInvoiceId: invoiceId,
            status: invoice.status,
            totalAmount: invoice.total,
          },
        };
      } else {
        pendingResult = { status: "pending", paymentUrl: null, requiredAction: null };
      }
    }
    if (
      applied &&
      (Date.parse(applied.periodStartsAt) / 1000 !== verified!.periodStartsAt ||
        Date.parse(applied.periodEndsAt) / 1000 !== verified!.periodEndsAt)
    )
      return yield* Effect.fail(unknown());
    const accept = Effect.fnUntraced(function* (tx: JazzTransaction) {
      const current = yield* readUpgrade(tx, options, operationId);
      if (current.operation.outcome === "accepted")
        return { changed: false, result: acceptedResult };
      if (current.operation.outcome === "closedWithoutActivation")
        return { changed: false, result: undefined };
      yield* checkAssignmentObservation(tx, options.tables, sourceObservation);
      const currentSource = yield* readPreparedPurchaseSource(
        tx,
        options.tables,
        current.operation,
      );
      if (
        !samePreparedSource(currentSource, original.context) ||
        current.customer.removalId !== null ||
        current.operation.outcome !== "unresolved" ||
        current.operation.resultAssignmentId !== null ||
        !current.request ||
        !Equal.equals(current.request, original.request) ||
        current.targetMapping.stripePriceId !== state.targetMapping.stripePriceId ||
        !samePendingInputs(current.operation, state.operation) ||
        current.source.id !== state.source.id ||
        current.target.id !== state.target.id
      )
        return yield* Effect.fail(conflict());
      const at = yield* DateTime.nowAsDate;
      const currentRequest = current.request;
      const correlation = yield* Effect.try({
        try: () => verifiedPaidRequestCorrelation(current.operation, currentRequest, invoiceId),
        catch: unknown,
      });
      const completedOperation = { ...current.operation, ...correlation };
      if (pendingResult) {
        // Accept correlation, not access. Only the SDK sender can establish that
        // it finished; recording a proven invoice must not invent that evidence.
        if (current.request.observedResourceId !== invoiceId)
          yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
            ...correlation,
          });
        return { changed: false, result: pendingResult };
      }
      if (closedWithoutActivation) {
        yield* completePurchase(tx, options.tables, operationId, {
          now: at,
          occupancy: purchaseCompletionStore(options.tables),
          evidence: {
            kind: "closed",
            customerRowId: current.customer.id,
            planVersionId: current.target.id,
            sourceAssignmentId: current.source.id,
            verifiedAt: now,
            reason: "UPGRADE_CLOSED_WITHOUT_ACTIVATION",
          },
        });
        yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
          ...correlation,
          ...retireAcceptedAction({ ...completedOperation, outcome: "closedWithoutActivation" }),
        });
        return { changed: false, result: undefined };
      }
      const completion = yield* completePurchase(tx, options.tables, operationId, {
        now: at,
        occupancy: purchaseCompletionStore(options.tables),
        evidence: {
          kind: "paidService",
          customerRowId: current.customer.id,
          planVersionId: current.target.id,
          sourceAssignmentId: current.source.id,
          verifiedAt: now,
          originalUpgrade: true,
          coverage: {
            startsAt: new Date(applied!.periodStartsAt),
            endsAt: new Date(applied!.periodEndsAt),
            verifiedAt: now,
          },
        },
      });
      yield* writeInvoiceProjection(tx, options.tables, {
        customerRowId: current.customer.id,
        invoice: verified!.invoice,
        expectedRevision: expectedInvoiceRevision,
        scope: destination,
      });
      yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
        ...correlation,
        subscriptionId: current.operation.sourceSubscriptionId,
        observationRevision: crypto.randomUUID(),
        appliedSubscriptionItemId: applied!.appliedTerms.subscriptionItemId,
        status: applied!.status,
        cancelAtPeriodEnd: applied!.cancelAtPeriodEnd,
        subscriptionScheduleId: applied!.subscriptionScheduleId,
        currentPeriodStartAt: new Date(applied!.periodStartsAt),
        currentPeriodEndAt: new Date(applied!.periodEndsAt),
        ...retireAcceptedAction({ ...completedOperation, outcome: "accepted" }),
      });
      return { changed: completion.changed, result: acceptedResult };
    });
    return { accept };
  });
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
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const initial = yield* transaction(options, (tx) => readWebhookClaim(tx, options.tables, claim));
  if (initial.status === "processed") return { changed: false };
  const input = initial.processingInput;
  if (input.kind !== "upgrade")
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "The upgrade claim is unavailable.",
      }),
    );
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
  const prepare =
    binding.operation.outcome === "accepted" ||
    binding.operation.outcome === "closedWithoutActivation"
      ? undefined
      : yield* bindUpgradeReconciliation(options, binding.operation.id, input);
  const observation =
    input.invoiceId !== null
      ? yield* prepareInvoiceObservation(options, { ...input, invoiceId: input.invoiceId })
      : undefined;
  const prepared = prepare ? yield* prepare : undefined;
  const accepted = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const currentClaim = yield* readWebhookClaim(tx, options.tables, claim);
      if (currentClaim.status === "processed") return { changed: false };
      if (!sameWebhookProcessingInput(input, currentClaim.processingInput))
        return yield* Effect.fail(
          new SynzaError({
            code: "CONFLICT",
            message: "Stored webhook input changed.",
          }),
        );
      const current = yield* readUpgradeNotificationBinding(tx, options, input);
      if (
        !current ||
        current.operation.id !== binding.operation.id ||
        current.customer.id !== binding.customer.id ||
        current.customer.removalId !== removalId
      )
        return yield* Effect.fail(unknown());
      const business = Effect.gen(function* () {
        return { changed: prepared ? (yield* prepared.accept(tx)).changed : false };
      }).pipe(
        Effect.mapError((error) =>
          error instanceof CustomerError || error instanceof PurchaseError
            ? new SynzaError(error)
            : error,
        ),
      );
      const result = observation ? yield* observation.accept(tx, business) : yield* business;
      yield* markWebhookProcessed(tx, options.tables, claim.eventRowId);
      return result;
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
  if (accepted.changed)
    yield* notifySubscriptionChange(
      { ...options, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
      binding.customer.customerId,
    );
  return accepted;
}, retryInvoiceObservation);
