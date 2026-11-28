import { DateTime, Effect, Schema, Stream } from "effect";
import {
  checkAssignmentObservation,
  readAssignmentObservation,
} from "./observation.storage.ts";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";
import {
  activatePaidAssignment,
  billingTransaction,
  SynzaError,
  type SubscribeResult,
} from "synza/effect";
import { makeStripeClient } from "../internal/stripeClient.ts";
import { stripeRequestOptions } from "../internal/stripeRequest.ts";
import { stripeDestination } from "../internal/stripeDestination.ts";
import {
  RetainedRequestsReadSchema,
  type RequestStep,
  type UpgradeContext,
} from "../jazz/stripe.payloads.ts";
import { resolveCapturedSelection } from "./purchase.storage.ts";
import { checkoutPageUrl } from "../checkout/purchase.storage.ts";
import type { PurchaseExecutionConfig } from "./purchaseExecution.model.ts";
import { resourceId, stripeListStream } from "../internal/stripeResource.ts";
import {
  clearLocalFuture,
  readPaidPurchase,
  type PaidPurchaseTables,
} from "./paidPurchase.storage.ts";
import { recordVerifiedInvoice } from "./invoiceEvidence.storage.ts";
import { readInvoiceRevision } from "../invoice/projection.storage.ts";
import {
  continuePaidTransition,
  paidTransitionMetadata,
  sendPaidTransitionRequest,
} from "./paidTransition.provider.ts";
import {
  decodeUpgradeRequest,
  makePaidTransitionStore,
  paidTransitionStep,
  type PaidTransitionStore,
} from "./paidTransition.storage.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";
import { verifyAppliedSubscriptionTerms } from "./terms.provider.ts";
import { verifySubscriptionEvidence } from "./evidence.provider.ts";
import { verifyUpgradeInvoice } from "./upgradeEvidence.provider.ts";
import { resolveSourceObservationOwner } from "./reconciliation.service.ts";
import { CapturedIntentSchema } from "../jazz/stripe.payloads.ts";

type Options = PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables };
export type UpgradeObservation = {
  readonly invoiceId: string | null;
  readonly requestKey: string | null;
  readonly metadata: Readonly<Record<string, string>>;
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
  billingTransaction(options.db, body).pipe(Effect.mapError(billingOperationError));
const sameRequest = Schema.toEquivalence(RetainedRequestsReadSchema);
const readUpgrade = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: Options,
  operationId: string,
) {
  const { tables } = options;
  const operations = yield* tx.all(tables.synza_stripe_subscription.where({ id: operationId }));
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
    sourceVersion.billingInterval !== target.billingInterval ||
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
  const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
    operation.retainedRequests ?? [],
  ).pipe(Effect.mapError(unknown));
  const upgrades = requests.filter((request) => paidTransitionStep(request) === "upgrade");
  if (upgrades.length > 1) return yield* Effect.fail(unknown());
  return {
    operation,
    customer,
    source,
    sourceVersion,
    target,
    association,
    sourceMapping,
    targetMapping,
    requests,
    request: upgrades[0],
  };
});
type State = Effect.Success<ReturnType<typeof readUpgrade>>;

const decodeUpgrade = Effect.fnUntraced(function* (state: State) {
  const request = state.request;
  if (
    !request ||
    !request.firstAttemptAt ||
    request.outcome === "confirmedFailure" ||
    `${request.accountId}:${request.livemode}` !== state.sourceMapping.publicationScope
  )
    return yield* Effect.fail(unknown());
  const { context, parameters } = yield* decodeUpgradeRequest(request, state.operation).pipe(
    Effect.mapError(unknown),
  );
  const item = parameters.items[0];
  if (
    item.price !== state.targetMapping.stripePriceId ||
    parameters.metadata.synza_transition_step !== "upgrade" ||
    context.periodStartsAt > parameters.proration_date ||
    parameters.proration_date >= context.periodEndsAt ||
    context.billingCycleAnchor > context.periodStartsAt
  )
    return yield* Effect.fail(unknown());
  return { request, context, parameters, item };
});

const invoiceEvidence = Effect.fnUntraced(function* (
  stripe: Stripe,
  state: State,
  original: Effect.Success<ReturnType<typeof decodeUpgrade>>,
  invoiceId: string,
) {
  const { context, parameters, item } = original;
  const currency = state.target.currency;
  const taxTreatment = state.target.taxTreatment;
  if (
    !currency ||
    !taxTreatment ||
    state.sourceVersion.amountMinor === null ||
    state.target.amountMinor === null
  )
    return yield* Effect.fail(unknown());
  return yield* verifyUpgradeInvoice({
    stripe,
    invoiceId,
    operationId: state.operation.id,
    stripeCustomerId: state.association.stripeCustomerId!,
    subscriptionId: state.operation.sourceSubscriptionId!,
    subscriptionItemId: item.id,
    sourceOperationId: context.sourceOperationId,
    sourceAssignmentId: state.source.id,
    sourceInvoiceId: context.sourceInvoiceId,
    sourcePriceId: state.sourceMapping.stripePriceId!,
    sourceProductId: state.sourceMapping.stripeProductId!,
    sourceAmountMinor: state.sourceVersion.amountMinor,
    targetPriceId: item.price,
    targetProductId: state.targetMapping.stripeProductId!,
    targetAmountMinor: state.target.amountMinor,
    currency,
    taxTreatment,
    prorationDate: parameters.proration_date,
    periodStartsAt: context.periodStartsAt,
    periodEndsAt: context.periodEndsAt,
    now: yield* DateTime.nowAsDate,
    authorizedDiscountIds: [],
  });
});

// @lat: [[subscriptions#Immediate upgrade charges]]
// Verify the source obligation before cleanup can remove future intent or
// before Stripe can credit unused source service.
const verifySourcePayment = Effect.fnUntraced(function* (
  options: Options,
  stripe: Stripe,
  captured: Effect.Success<ReturnType<typeof readPaidPurchase>>,
  destination: { readonly accountId: string; readonly livemode: boolean },
) {
  const source = yield* transaction(options, (tx) =>
    Effect.gen(function* () {
      const rows = yield* tx.all(
        options.tables.synza_stripe_subscription.where({ id: captured.fact.operationId }),
      );
      const row = rows[0];
      if (!row) return yield* Effect.fail(unknown());
      const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
        row.retainedRequests ?? [],
      ).pipe(Effect.mapError(unknown));
      return requests.some(
        (request) =>
          paidTransitionStep(request) === "upgrade" &&
          request.observedResourceId === captured.fact.invoiceId,
      )
        ? yield* readUpgrade(tx, options, row.id)
        : undefined;
    }),
  );
  if (source) {
    const original = yield* decodeUpgrade(source);
    const verified = yield* invoiceEvidence(stripe, source, original, captured.fact.invoiceId);
    if (!verified) return yield* Effect.fail(unknown());
    return;
  }
  const terms = captured.sourceVersion;
  if (
    terms.amountMinor === null ||
    !terms.currency ||
    !terms.billingInterval ||
    !terms.taxTreatment ||
    !captured.sourceProductId
  )
    return yield* Effect.fail(unknown());
  const invoice = yield* Effect.tryPromise({
    try: () => stripe.invoices.retrieve(captured.fact.invoiceId, {}, stripeRequestOptions),
    catch: unknown,
  });
  const metadata = invoice.parent?.subscription_details?.metadata;
  if (!metadata?.synza_operation_id || !metadata.synza_plan_version_id)
    return yield* Effect.fail(unknown());
  let invoiceCorrelation;
  if (
    metadata.synza_operation_id !== captured.fact.operationId ||
    metadata.synza_plan_version_id !== captured.source.planVersionId
  ) {
    const owner = yield* transaction(options, (tx) =>
      resolveSourceObservationOwner(
        tx,
        options.tables,
        {
          kind: "coverage",
          operationId: metadata.synza_operation_id,
          invoiceId: captured.fact.invoiceId,
          subscriptionItemId: captured.fact.itemId,
          periodStartsAt: captured.fact.periodStartsAt,
          periodEndsAt: captured.fact.boundary,
        },
        {
          ...destination,
          stripeCustomerId: captured.stripeCustomerId,
          subscriptionId: captured.operation.sourceSubscriptionId!,
          planVersionId: metadata.synza_plan_version_id,
        },
      ),
    );
    if (
      !owner ||
      owner.owner.id !== captured.fact.operationId ||
      owner.owner.customerId !== captured.operation.customerId ||
      owner.owner.resultAssignmentId !== captured.source.id
    )
      return yield* Effect.fail(unknown());
    invoiceCorrelation = {
      operationId: owner.observed.id,
      planVersionId: owner.observed.planVersionId,
    };
  }
  const verified = yield* verifySubscriptionEvidence({
    stripe,
    intent: {
      kind: "coverage",
      subscriptionId: captured.operation.sourceSubscriptionId!,
      invoiceId: captured.fact.invoiceId,
      subscriptionItemId: captured.fact.itemId,
      assignmentId: captured.source.id,
      livemode: destination.livemode,
      periodStartsAt: captured.fact.periodStartsAt,
      periodEndsAt: captured.fact.boundary,
      ...(invoiceCorrelation ? { invoiceCorrelation } : {}),
    },
    operationId: captured.fact.operationId,
    planVersionId: captured.source.planVersionId,
    stripeCustomerId: captured.stripeCustomerId,
    productId: captured.sourceProductId,
    priceId: captured.fact.priceId,
    terms: {
      productId: captured.sourceProductId,
      amountMinor: terms.amountMinor,
      currency: terms.currency,
      interval: terms.billingInterval,
      taxTreatment: terms.taxTreatment,
    },
    now: yield* DateTime.nowAsDate,
    authorizedDiscountIds: [],
  });
  if (!verified) return yield* Effect.fail(unknown());
});

const sendStep = (
  options: Options,
  store: PaidTransitionStore,
  request: RequestStep,
  subscriptionId: string,
) =>
  sendPaidTransitionRequest(options, store, request, (stripe) =>
    Effect.tryPromise({
      try: () =>
        stripe.subscriptions.update(subscriptionId, request.parameters, {
          ...stripeRequestOptions,
          idempotencyKey: request.idempotencyKey,
        }),
      catch: unknown,
    }),
  );

const configureCardCollection = Effect.fnUntraced(function* (
  options: Options,
  stripe: Stripe,
  state: State,
  store: PaidTransitionStore,
  subscription: Stripe.Subscription,
) {
  const retained = (yield* store.read()).requests.find(
    (request) => paidTransitionStep(request) === "configureCardCollection",
  );
  const methods = subscription.payment_settings?.payment_method_types;
  if (!retained && methods?.length === 1 && methods[0] === "card") return subscription;
  const prepared = yield* store.prepare(
    "configureCardCollection",
    `/v1/subscriptions/${subscription.id}`,
    subscription.id,
    (requestId) => ({
      payment_settings: { payment_method_types: ["card"] },
      metadata: paidTransitionMetadata(
        state.operation.id,
        state.target.id,
        requestId,
        "configureCardCollection",
      ),
    }),
  );
  const observed = prepared.send
    ? yield* sendStep(options, store, prepared.request, subscription.id)
    : yield* Effect.tryPromise({
        try: () => stripe.subscriptions.retrieve(subscription.id, {}, stripeRequestOptions),
        catch: unknown,
      });
  if (
    observed.id !== subscription.id ||
    resourceId(observed.customer) !== state.association.stripeCustomerId ||
    observed.payment_settings?.payment_method_types?.length !== 1 ||
    observed.payment_settings.payment_method_types[0] !== "card" ||
    observed.metadata.synza_request_id !== prepared.request.requestId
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
  const state = yield* transaction(options, (tx) => readUpgrade(tx, options, operationId));
  if (state.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
  if (state.operation.outcome !== "unresolved" || state.customer.removalId !== null)
    return yield* Effect.fail(conflict());
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
  const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
    Effect.mapError(unknown),
  );
  if (destination.scope !== state.sourceMapping.publicationScope)
    return yield* Effect.fail(unknown());
  let sourceObservation = yield* transaction(options, (tx) =>
    readAssignmentObservation(tx, options.tables, {
      customerId: state.customer.id,
      assignmentId: state.source.id,
      planVersionId: state.source.planVersionId,
      subscriptionId: state.operation.sourceSubscriptionId!,
    }),
  );
  let clearedObservation: typeof sourceObservation | undefined;
  const store = makePaidTransitionStore({
    ...options,
    operationId,
    accountId: destination.accountId,
    livemode: destination.livemode,
    acceptClearance: (tx, operation, clearance) =>
      Effect.gen(function* () {
        yield* checkAssignmentObservation(tx, options.tables, sourceObservation);
        yield* clearLocalFuture(tx, options.tables, operation, clearance);
        clearedObservation = yield* readAssignmentObservation(
          tx,
          options.tables,
          sourceObservation.identity,
        );
      }).pipe(Effect.mapError(billingOperationError)),
  });
  const transitionStore = {
    ...store,
    confirm: Effect.fnUntraced(function* (...args: Parameters<typeof store.confirm>) {
      clearedObservation = undefined;
      yield* store.confirm(...args);
      if (clearedObservation) sourceObservation = clearedObservation;
    }),
  };
  if (!state.request) {
    const captured = yield* transaction(options, (tx) =>
      readPaidPurchase(tx, options.tables, operationId),
    );
    yield* verifySourcePayment(options, stripe, captured, destination);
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
      stripe,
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
      now.getTime() >= captured.fact.boundary * 1000
    )
      return yield* Effect.fail(unknown());
    const context: UpgradeContext = {
      sourceOperationId: captured.fact.operationId,
      sourceInvoiceId: captured.fact.invoiceId,
      periodStartsAt: captured.fact.periodStartsAt,
      periodEndsAt: captured.fact.boundary,
      billingCycleAnchor: subscription.billing_cycle_anchor,
    };
    const prepared = yield* store.prepare(
      "upgrade",
      `/v1/subscriptions/${subscription.id}`,
      subscription.id,
      (requestId) =>
        ({
          payment_behavior: "pending_if_incomplete",
          proration_behavior: "always_invoice",
          billing_cycle_anchor: { type: "unchanged" },
          proration_date: Math.floor(now.getTime() / 1000),
          items: [{ id: item.id, price: state.targetMapping.stripePriceId!, quantity: 1 }],
          metadata: paidTransitionMetadata(operationId, state.target.id, requestId, "upgrade"),
        }) satisfies Stripe.SubscriptionUpdateParams,
      context,
    );
    if (prepared.send) {
      const result = yield* sendStep(options, store, prepared.request, subscription.id);
      const invoiceId = resourceId(result.latest_invoice);
      if (
        result.id !== subscription.id ||
        resourceId(result.customer) !== captured.stripeCustomerId ||
        !invoiceId ||
        invoiceId === context.sourceInvoiceId
      )
        return yield* Effect.fail(unknown());
      // For this step the observed result is the original invoice, not a
      // mutable Subscription latest-invoice pointer on a later read.
      const checkpoint = yield* Effect.result(store.confirm(prepared.request, invoiceId));
      if (checkpoint._tag === "Failure") {
        const current = yield* transaction(options, (tx) => readUpgrade(tx, options, operationId));
        if (
          current.operation.outcome === "accepted" &&
          current.request?.requestId === prepared.request.requestId &&
          current.request.observedResourceId === invoiceId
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
  stripe: Stripe,
  state: State,
  original: Effect.Success<ReturnType<typeof decodeUpgrade>>,
  observation?: UpgradeObservation,
) {
  const retained = original.request.observedResourceId;
  if (retained) {
    if (observation?.invoiceId && observation.invoiceId !== retained)
      return yield* Effect.fail(unknown());
    return retained;
  }
  const matches: string[] = [];
  yield* stripeListStream(() =>
    stripe.invoices.list(
      {
        customer: state.association.stripeCustomerId!,
        subscription: state.operation.sourceSubscriptionId!,
        limit: 100,
      },
      stripeRequestOptions,
    ),
  ).pipe(
    Stream.runForEach((invoice) =>
      Effect.try({
        try: () => {
          const metadata = invoice.parent?.subscription_details?.metadata;
          const signedOriginal =
            observation?.invoiceId === invoice.id &&
            observation.requestKey === original.request.idempotencyKey;
          if (
            invoice.billing_reason === "subscription_update" &&
            (signedOriginal ||
              (metadata?.synza_operation_id === state.operation.id &&
                metadata.synza_request_id === original.request.requestId &&
                metadata.synza_plan_version_id === state.target.id))
          )
            matches.push(invoice.id);
        },
        catch: unknown,
      }),
    ),
    Effect.mapError(unknown),
    Effect.catchDefect(() => Effect.fail(unknown())),
  );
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
  const state = yield* transaction(options, (tx) => readUpgrade(tx, options, operationId));
  const original = yield* decodeUpgrade(state);
  return Effect.gen(function* () {
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    const destination = yield* stripeDestination(stripe, stripeRequestOptions).pipe(
      Effect.mapError(unknown),
    );
    if (`${original.request.accountId}:${original.request.livemode}` !== destination.scope)
      return yield* Effect.fail(unknown());
    const invoiceId = yield* findOriginalInvoice(stripe, state, original, observation);
    const expectedInvoiceRevision = yield* transaction(options, (tx) =>
      readInvoiceRevision(tx, options.tables, invoiceId),
    );
    const invoice = yield* Effect.tryPromise({
      try: () =>
        stripe.invoices.retrieve(
          invoiceId,
          { expand: ["amount_paid_off_stripe"] },
          stripeRequestOptions,
        ),
      catch: unknown,
    });
    if (
      invoice.id !== invoiceId ||
      resourceId(invoice.customer) !== state.association.stripeCustomerId ||
      invoice.livemode !== destination.livemode ||
      invoice.billing_reason !== "subscription_update" ||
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
    let terminalUnpaid = false;
    if (
      invoice.status === "void" &&
      original.request.senderFinishedAt &&
      subscription.pending_update === null &&
      subscription.items.has_more === false &&
      subscription.items.data.length === 1 &&
      sourceItem?.id === original.item.id &&
      sourceItem.quantity === 1 &&
      sourceItem.current_period_start === context.periodStartsAt &&
      sourceItem.current_period_end === context.periodEndsAt &&
      sourceItem.price.id === state.sourceMapping.stripePriceId &&
      subscription.billing_cycle_anchor === context.billingCycleAnchor
    ) {
      const allocations = yield* stripeListStream(() =>
        stripe.invoicePayments.list({ invoice: invoiceId, limit: 100 }, stripeRequestOptions),
      ).pipe(
        Stream.runCollect,
        Effect.mapError(unknown),
        Effect.catchDefect(() => Effect.fail(unknown())),
      );
      terminalUnpaid =
        invoice.amount_paid === 0 &&
        invoice.amount_paid_off_stripe === 0 &&
        invoice.pre_payment_credit_notes_amount === 0 &&
        invoice.post_payment_credit_notes_amount === 0 &&
        Number.isSafeInteger(invoice.status_transitions.voided_at) &&
        invoice.status_transitions.voided_at! * 1000 <= now.getTime() &&
        allocations.every(
          (value) =>
            resourceId(value.invoice) === invoiceId &&
            value.livemode === destination.livemode &&
            value.currency === state.target.currency &&
            value.status === "canceled" &&
            (value.amount_paid === null || value.amount_paid === 0),
        );
    }
    const verified = terminalUnpaid
      ? undefined
      : yield* invoiceEvidence(stripe, state, original, invoiceId);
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
          billingCycleAnchor: context.billingCycleAnchor,
          now,
        })
      : undefined;
    let pendingResult: SubscribeResult | undefined;
    if (!terminalUnpaid && (!verified || !applied)) {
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
      (Date.parse(applied.periodStartsAt) / 1000 !== context.periodStartsAt ||
        Date.parse(applied.periodEndsAt) / 1000 !== context.periodEndsAt)
    )
      return yield* Effect.fail(unknown());
    const accept = Effect.fnUntraced(function* (tx: JazzTransaction) {
      const current = yield* readUpgrade(tx, options, operationId);
      if (current.operation.outcome === "accepted")
        return { changed: false, result: acceptedResult };
      if (current.operation.outcome === "terminalUnpaid")
        return { changed: false, result: undefined };
      if (
        current.customer.removalId !== null ||
        current.operation.outcome !== "unresolved" ||
        !current.request ||
        !sameRequest([current.request], [original.request]) ||
        current.source.id !== state.source.id ||
        current.target.id !== state.target.id
      )
        return yield* Effect.fail(conflict());
      const at = yield* DateTime.nowAsDate;
      const retainedRequests = current.requests.map((request) =>
        request.requestId === original.request.requestId
          ? {
              ...request,
              outcome: "verifiedResult" as const,
              observedResourceId: invoiceId,
              outcomeObservedAt: at.toISOString(),
            }
          : request,
      );
      if (pendingResult) {
        // Accept correlation, not access. Only the SDK sender can establish that
        // it finished; recording a proven invoice must not invent that evidence.
        if (
          current.request.observedResourceId !== invoiceId ||
          current.request.outcome !== "verifiedResult"
        )
          yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
            retainedRequests,
            updatedAt: at,
          });
        return { changed: false, result: pendingResult };
      }
      if (terminalUnpaid) {
        yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
          outcome: "terminalUnpaid",
          outcomeReason: "UPGRADE_EXPIRED_UNPAID",
          outcomeRecordedAt: at,
          updatedAt: at,
          retainedRequests,
        });
        return { changed: false, result: undefined };
      }
      const intent = yield* Schema.decodeUnknownEffect(CapturedIntentSchema)(
        current.operation.capturedIntent,
      ).pipe(Effect.mapError(unknown));
      const selection = yield* resolveCapturedSelection(
        tx,
        options.tables,
        current.customer,
        current.operation,
        intent,
      );
      if (selection.source?.id !== state.source.id) return yield* Effect.fail(conflict());
      const assignmentId = yield* activatePaidAssignment(tx, options.tables, {
        customerRowId: current.customer.id,
        planVersionId: current.target.id,
        sourceAssignmentId: current.source.id,
        now: at,
        verifiedCoverage: {
          startsAt: new Date(applied!.periodStartsAt),
          endsAt: new Date(applied!.periodEndsAt),
          verifiedAt: now,
        },
      });
      yield* recordVerifiedInvoice(tx, options.tables, {
        customerRowId: current.customer.id,
        operationId,
        assignmentId,
        now: at,
        invoice: verified!,
        expectedRevision: expectedInvoiceRevision,
      });
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
        outcome: "accepted",
        resultAssignmentId: assignmentId,
        subscriptionId: current.operation.sourceSubscriptionId,
        outcomeRecordedAt: at,
        updatedAt: at,
        syncedAt: now,
        appliedTerms: applied!.appliedTerms,
        status: applied!.status,
        cancelAtPeriodEnd: applied!.cancelAtPeriodEnd,
        subscriptionScheduleId: applied!.subscriptionScheduleId,
        itemPeriods: [
          {
            subscriptionItemId: original.item.id,
            periodStartAt: applied!.periodStartsAt,
            periodEndAt: applied!.periodEndsAt,
          },
        ],
        retainedRequests,
      });
      return { changed: true, result: acceptedResult };
    });
    return { accept };
  });
});
