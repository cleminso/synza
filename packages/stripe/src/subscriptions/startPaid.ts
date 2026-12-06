import { DateTime, Effect, Equal, Option } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  resolveDestinations,
  type PurchaseIntegration,
  type SubscribeResult,
  notifySubscriptionChange,
  type SubscriptionCallbacks,
  completePurchase,
} from "synza/subscription";

import { connectStripeCustomer, customerPages, readAssociation } from "#customers/association.ts";
import { synchronizeCustomer } from "#customers/synchronize.ts";
import { readInvoiceRevision } from "#invoices/projection.ts";
import { makeStripeClient } from "#provider/client.ts";
import { stripeRequestOptions } from "#provider/requestPolicy.ts";
import { completeListEffect, resourceId } from "#provider/resources.ts";
import { acceptPaid, acceptedPurchaseResult as acceptedResult } from "#subscriptions/acceptPaid.ts";
import {
  readPriceTaxTreatment,
  readSubscriptionItems,
  readSubscriptionObservation,
} from "#subscriptions/appliedTerms.ts";
import {
  cancelCrossCurrencySource,
  type PaidTransitionContext,
} from "#subscriptions/changeFuture.ts";
import type {
  PurchaseExecutionConfig,
  PaidPurchaseExecutionTables as PaidPurchaseTables,
} from "#subscriptions/execute.ts";
import {
  checkAssignmentObservation,
  readAssignmentObservation,
} from "#subscriptions/observations.ts";
import { readPurchaseState } from "#subscriptions/purchase.ts";
import {
  operationMetadataKey,
  productMetadataKey,
  requestMetadataKey,
  versionMetadataKey,
} from "#subscriptions/purchase.ts";
import {
  assertOperationScope,
  checkOperationCorrelation,
  readPurchaseActionOwner,
  type PurchaseTables,
  type PurchaseOwnership,
} from "#subscriptions/purchase.ts";
import { purchaseActionRequestId } from "#subscriptions/purchase.ts";
import { makeSubscriptionRead, type SubscriptionReadTables } from "#subscriptions/read.ts";
import {
  readSettlementInvoice,
  verifySubscriptionIdentity,
  verifySubscriptionEvidence,
  type SubscriptionEvidenceOptions,
} from "#subscriptions/settlement.ts";
import { preparePaidPurchase, readPaidPurchase } from "#subscriptions/source.ts";
import { webhookCompletionError, type WebhookProcessingFailure } from "#webhooks/inbox.ts";
import { acceptWebhookClaim, type WebhookTables } from "#webhooks/inbox.ts";
import { type WebhookProcessingInput } from "#webhooks/input.ts";

import { checkoutPageUrl, invoiceContinuation } from "./paymentContinuation.ts";
import { makePurchaseFacts } from "./purchase.ts";

type CheckoutOptions = PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables };
type InitialPurchaseIdentity = {
  readonly requestId: string;
  readonly accountId: string | null;
  readonly livemode: boolean | null;
};

const initialPurchaseIdentity = (operation: PurchaseOwnership) =>
  Effect.try({
    try: () => {
      return {
        requestId: purchaseActionRequestId(operation, "create"),
        accountId: operation.accountId,
        livemode: operation.livemode,
      };
    },
    catch: () => checkoutError("The original purchase request identity is unavailable."),
  });

const loadPurchase = (options: CheckoutRecoveryOptions, operationId: string) =>
  checkoutTransaction(options, (tx) => readCheckoutPurchase(tx, options.tables, operationId));

function stripeRead<A>(read: () => Promise<A>) {
  return Effect.tryPromise({
    try: read,
    catch: () => checkoutError("Stripe did not provide complete purchase evidence."),
  });
}

// @lat: [[purchases#Reentry and replay]]
// The invocation that inserted the purchase starts payment. Later calls recover
// its original provider results under the accepted purchase identity.
export const continueCheckoutPurchase = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  operationId: string,
  invocation: Parameters<PurchaseIntegration<SynzaError>["continuePurchase"]>[1],
  created: boolean,
) {
  const initial = yield* loadPurchase(options, operationId);
  if (initial.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
  if (initial.operation.outcome !== "unresolved") {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The purchase is already closed." }),
    );
  }
  const destinations = yield* Effect.try({
    try: () => {
      const resolved = resolveDestinations(invocation, undefined, invocation.approvedReturnOrigins);
      if (!resolved.successUrl || !resolved.cancelUrl)
        throw new SynzaError({
          code: "INVALID_INPUT",
          message: "This purchase requires success and cancel destinations.",
        });
      return { successUrl: resolved.successUrl, cancelUrl: resolved.cancelUrl };
    },
    catch: publicBillingError,
  });
  if (initial.sourceVersion?.amountMinor != null) {
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    yield* preparePaidPurchase(options, stripe, operationId);
  }
  if (initial.customer.removalId !== null) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
    );
  }
  let association = yield* checkoutTransaction(options, (tx) =>
    readAssociation(tx, options.tables, initial.customer.id),
  );
  if (!association?.stripeCustomerId) {
    yield* synchronizeCustomer(options, initial.customer.id).pipe(
      Effect.mapError(publicBillingError),
    );
    association = yield* checkoutTransaction(options, (tx) =>
      readAssociation(tx, options.tables, initial.customer.id),
    );
  }
  const stripeCustomerId = association?.stripeCustomerId;
  if (!stripeCustomerId) {
    return yield* uncertainCheckout("The Stripe Customer association is unavailable.");
  }
  const connection = yield* connectStripeCustomer(options).pipe(
    Effect.mapError(publicBillingError),
  );
  const recovered = created
    ? yield* createInitialPurchase(options, operationId, connection, {
        ...invocation,
        ...destinations,
      })
    : yield* recoverInitialPurchase(options, operationId, connection);
  if (!recovered)
    return yield* uncertainCheckout("The original purchase request requires provider evidence.");
  if (recovered.kind === "accepted") return { changed: false, result: acceptedResult };
  if (recovered.kind === "direct") {
    const prepared = yield* prepareInitialPurchase(options, operationId);
    const accepted = yield* checkoutTransaction(options, prepared.accept);
    if ("closed" in accepted && accepted.closed)
      return yield* Effect.fail(
        new SynzaError({ code: "CONFLICT", message: "The original Subscription expired unpaid." }),
      );
    return accepted;
  }
  const session = recovered.session;
  const state = yield* loadPurchase(options, operationId);
  if (state.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
  if (state.operation.outcome !== "unresolved")
    return yield* uncertainCheckout("The original purchase is closed.");
  if (session.status !== "complete")
    yield* checkCheckoutActivation(state, state.request, session, connection);
  if (
    session.status === "expired" &&
    session.subscription === null &&
    session.payment_status === "unpaid"
  ) {
    yield* closeUnpaidCheckout(options, operationId, state.request, session);
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The original Checkout expired unpaid." }),
    );
  }
  if (session.status === "open") {
    yield* Effect.try({
      try: () => {
        if (!session.success_url || !session.cancel_url)
          throw checkoutError("The original Checkout destinations are unavailable.");
        return resolveDestinations(
          { successUrl: session.success_url, cancelUrl: session.cancel_url },
          undefined,
          invocation.approvedReturnOrigins,
        );
      },
      catch: publicBillingError,
    });
    const now = yield* DateTime.nowAsDate;
    const url = checkoutPageUrl(session.url);
    if (
      !url ||
      !Number.isSafeInteger(session.expires_at) ||
      session.expires_at * 1000 <= now.getTime()
    ) {
      return yield* uncertainCheckout("Checkout has no usable payment continuation.");
    }
    return {
      changed: false,
      result: {
        status: "interaction_required",
        paymentUrl: url,
        requiredAction: null,
      } satisfies SubscribeResult,
    };
  }
  const prepared = yield* prepareCheckoutActivation(
    options,
    state,
    state.request,
    session,
    connection,
  );
  if (prepared.kind === "pending") return prepared.result;
  return yield* checkoutTransaction(options, prepared.accept);
});

const checkCheckoutActivation = Effect.fnUntraced(function* (
  state: Effect.Success<ReturnType<typeof readCheckoutPurchase>>,
  request: InitialPurchaseIdentity,
  session: Stripe.Checkout.Session,
  connection: Effect.Success<ReturnType<typeof connectStripeCustomer>>,
) {
  if (
    !sameInitialPurchaseIdentity(state.request, request) ||
    !matchesSession(session, state, request) ||
    state.operation.accountId !== connection.accountId ||
    state.operation.livemode !== connection.livemode
  )
    return yield* uncertainCheckout("Checkout does not match its captured operation.");
  if (state.customer.removalId !== null)
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
    );
});

// @lat: [[stripe#Payment coverage evidence]]
// Both initial routes verify the same current applied item and qualifying paid
// invoice. Retained invoice work can still require its exact invoice identity.
const observeInitialPayment = Effect.fnUntraced(function* (
  options: CheckoutOptions,
  state: Effect.Success<ReturnType<typeof readCheckoutPurchase>>,
  connection: Connection,
  observed: {
    readonly subscription: Stripe.Subscription;
    readonly items: readonly Stripe.SubscriptionItem[];
  },
  intent: Exclude<SubscriptionEvidenceOptions["intent"], { kind: "coverage" }>,
  invoiceId?: string,
) {
  const { target, mapping, operation, stripeCustomerId } = state;
  if (
    !stripeCustomerId ||
    target.amountMinor === null ||
    !target.currency ||
    !target.billingInterval ||
    !target.taxTreatment ||
    !mapping.stripePriceId ||
    !mapping.stripeProductId
  )
    return yield* uncertainCheckout("The captured paid terms are unavailable.");
  const price = observed.items[0]?.price;
  if (!price) return yield* uncertainCheckout("The applied Price is unavailable.");
  const taxTreatment = yield* readPriceTaxTreatment(connection.stripe, price, target.currency);
  const settlementId = invoiceId ?? resourceId(observed.subscription.latest_invoice);
  const invoiceRevision = settlementId
    ? yield* checkoutTransaction(options, (tx) =>
        readInvoiceRevision(tx, options.tables, settlementId, connection),
      )
    : null;
  const settlement = settlementId
    ? yield* readSettlementInvoice(connection.stripe, settlementId)
    : { invoice: null, lines: [] };
  const now = yield* DateTime.nowAsDate;
  const evidence = yield* Effect.try({
    try: () =>
      verifySubscriptionEvidence({
        ...observed,
        ...settlement,
        price,
        taxTreatment,
        invoiceRevision,
        intent,
        operationId: operation.id,
        planVersionId: operation.planVersionId,
        stripeCustomerId,
        priceId: mapping.stripePriceId!,
        terms: {
          productId: mapping.stripeProductId!,
          amountMinor: target.amountMinor!,
          currency: target.currency!,
          interval: target.billingInterval!,
          taxTreatment: target.taxTreatment!,
        },
        now,
      }),
    catch: () => checkoutError("Initial payment evidence is invalid."),
  });
  return {
    evidence,
    settlement,
    settlementId,
    invoiceRevision,
    invoiceObservation: settlement.invoice
      ? {
          kind: "observed" as const,
          invoice: settlement.invoice,
          expectedRevision: invoiceRevision,
        }
      : { kind: "unobserved" as const },
  };
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Command and notification completion verify target payment before continuing
// original-source cancellation. The caller fences atomic acceptance separately.
const prepareCheckoutActivation = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  state: Effect.Success<ReturnType<typeof readCheckoutPurchase>>,
  request: InitialPurchaseIdentity,
  session: Stripe.Checkout.Session,
  connection: Effect.Success<ReturnType<typeof connectStripeCustomer>>,
  exactInvoiceId?: string,
  reconcileOnly = false,
) {
  yield* checkCheckoutActivation(state, request, session, connection);
  const operationId = state.operation.id;
  const stripeCustomerId = state.stripeCustomerId;
  if (!stripeCustomerId) return yield* uncertainCheckout("The Checkout Customer is unavailable.");
  if (session.status !== "complete")
    return yield* uncertainCheckout("Checkout does not match its captured operation.");
  const { amountMinor, currency, billingInterval, taxTreatment } = state.target;
  const priceId = state.mapping.stripePriceId;
  const productId = state.mapping.stripeProductId;
  if (
    amountMinor === null ||
    !currency ||
    !billingInterval ||
    !taxTreatment ||
    !productId ||
    !priceId
  ) {
    return yield* uncertainCheckout("Captured billing terms are incomplete.");
  }
  const now = yield* DateTime.nowAsDate;
  const claim = {
    intent: { kind: "checkout", session, invoiceId: exactInvoiceId },
    operationId,
    planVersionId: state.operation.planVersionId,
    stripeCustomerId,
    priceId,
    terms: { productId, amountMinor, currency, interval: billingInterval, taxTreatment },
    now,
  } as const;
  const identity = yield* Effect.try({
    try: () => verifySubscriptionIdentity(claim),
    catch: () => checkoutError("Checkout Subscription identity is unavailable."),
  });
  if (!identity) return yield* uncertainCheckout("Checkout Subscription identity is unavailable.");
  const observed = yield* readSubscriptionObservation(connection.stripe, identity.subscriptionId);
  const {
    evidence,
    settlement,
    settlementId: invoiceId,
    invoiceObservation,
  } = yield* observeInitialPayment(
    options,
    state,
    connection,
    observed,
    claim.intent,
    exactInvoiceId,
  );
  if (!evidence || evidence.status !== "active" || evidence.appliedTerms === null) {
    const continuationId = resourceId(session.invoice);
    const invoice =
      continuationId === invoiceId
        ? settlement.invoice
        : continuationId
          ? yield* stripeRead(() =>
              connection.stripe.invoices.retrieve(continuationId, {}, stripeRequestOptions),
            )
          : null;
    return {
      kind: "pending" as const,
      invoiceObservation,
      result: yield* invoiceContinuation(invoice, {
        invoiceId: continuationId,
        stripeCustomerId,
        subscriptionId: identity.subscriptionId,
        livemode: session.livemode,
      }),
    };
  }
  const appliedTerms = evidence.appliedTerms;
  // Binding is independent of access and leaves source mutation safeguards intact.
  yield* checkpointSession(options, operationId, request, session);
  // @lat: [[provider#Cross-currency verification]]
  // Synza continues this retained cancellation without host reentry. Unknown
  // execution grants no target access and is not proof of eventual completion.
  const sourceCancellation =
    state.sourceVersion?.amountMinor != null
      ? yield* cancelCheckoutSource(
          options,
          operationId,
          connection,
          stripeCustomerId,
          reconcileOnly,
        ).pipe(
          Effect.catchIf(
            (error) => error.code === "OUTCOME_UNKNOWN",
            () => Effect.void,
          ),
        )
      : undefined;
  if (state.sourceVersion?.amountMinor != null && !sourceCancellation)
    return {
      kind: "pending" as const,
      invoiceObservation,
      result: {
        changed: false,
        result: {
          status: "pending",
          paymentUrl: null,
          requiredAction: null,
        } satisfies SubscribeResult,
      },
    };
  // @lat: [[subscriptions#Accepted access]]
  // Provider I/O has finished. Recheck the original source and accept evidence,
  // finite coverage, Allowances, and outcome in one database-only transaction.
  const accept = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const current = yield* readCheckoutPurchase(tx, options.tables, operationId);
    if (current.operation.outcome === "accepted")
      return { changed: false, result: acceptedResult, invoiceProjectionWritten: false };
    if (
      current.customer.removalId !== null ||
      current.operation.outcome !== "unresolved" ||
      (current.operation.checkoutSessionId !== null &&
        current.operation.checkoutSessionId !== session.id) ||
      (current.operation.subscriptionId !== null &&
        current.operation.subscriptionId !== resourceId(session.subscription)) ||
      !sameInitialPurchaseIdentity(current.request, request) ||
      current.mapping.stripePriceId !== priceId ||
      current.mapping.stripeProductId !== productId ||
      !matchesSession(session, current, current.request) ||
      current.operation.sourceAssignmentId !== state.operation.sourceAssignmentId ||
      current.target.amountMinor !== state.target.amountMinor ||
      current.target.currency !== state.target.currency ||
      current.target.billingInterval !== state.target.billingInterval ||
      current.target.taxTreatment !== state.target.taxTreatment
    )
      return yield* Effect.fail(
        new SynzaError({ code: "CONFLICT", message: "Purchase eligibility changed." }),
      );
    if (sourceCancellation) {
      yield* checkAssignmentObservation(tx, options.tables, sourceCancellation.observation);
      const paid = yield* readPaidPurchase(tx, options.tables, operationId);
      const original = sourceCancellation.captured;
      if (
        !current.operation.sourceCancellationConfirmed ||
        (sourceCancellation.request &&
          purchaseActionRequestId(current.operation, "cancelAtPeriodEnd") !==
            sourceCancellation.request.requestId) ||
        current.operation.pendingKind !== null ||
        paid.kind !== "crossCurrency" ||
        paid.operation.sourceSubscriptionId !== original.operation.sourceSubscriptionId ||
        paid.source.id !== original.source.id ||
        paid.fact.itemId !== original.fact.itemId ||
        paid.fact.priceId !== original.fact.priceId ||
        paid.fact.boundary !== original.fact.boundary ||
        paid.stripeCustomerId !== original.stripeCustomerId ||
        paid.scope !== original.scope ||
        paid.target.id !== original.target.id
      )
        return yield* uncertainCheckout("The captured source cancellation evidence changed.");
    }
    const accepted = yield* acceptPaid(
      tx,
      options.tables,
      current.operation,
      { ...evidence, appliedTerms },
      connection,
      {
        kind: "checkout",
        checkoutSessionId: session.id,
        subscriptionId: resourceId(session.subscription)!,
        sourceCancellation: sourceCancellation
          ? {
              proof: {
                assignmentId: sourceCancellation.captured.source.id,
                endsAt: new Date(sourceCancellation.captured.fact.boundary * 1000),
                verifiedAt: sourceCancellation.verifiedAt,
              },
              observation: sourceCancellation.observation,
              cancelAtPeriodEnd: sourceCancellation.cancelAtPeriodEnd,
            }
          : undefined,
      },
    );
    return accepted;
  });
  return { kind: "ready" as const, accept, invoiceObservation };
});

const cancelCheckoutSource = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  operationId: string,
  connection: Effect.Success<ReturnType<typeof connectStripeCustomer>>,
  stripeCustomerId: string,
  reconcileOnly: boolean,
) {
  const { captured, observation } = yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const captured = yield* readPaidPurchase(tx, options.tables, operationId);
      // @lat: [[stripeExecution#Processing and recovery decisions]]
      // Maintenance verifies confirmed cancellation with an empty mutation slot.
      // Monotonic confirmation keeps this verification separate from admission.
      if (
        reconcileOnly &&
        (!captured.operation.sourceCancellationConfirmed || captured.operation.pendingKind !== null)
      )
        return yield* uncertainCheckout("Source cancellation requires execution continuation.");
      const observation = yield* readAssignmentObservation(tx, options.tables, {
        customerId: captured.operation.customerId,
        assignmentId: captured.source.id,
        planVersionId: captured.source.planVersionId,
        subscriptionId: captured.operation.sourceSubscriptionId!,
      });
      return { captured, observation };
    }),
  );
  if (
    captured.kind !== "crossCurrency" ||
    captured.stripeCustomerId !== stripeCustomerId ||
    captured.scope !== `${connection.accountId}:${connection.livemode}`
  ) {
    return yield* uncertainCheckout("The original cross-currency source is inconsistent.");
  }
  const context = {
    kind: "crossCurrencyCancellation",
    operationId,
    planVersionId: captured.target.id,
    accountId: connection.accountId,
    livemode: connection.livemode,
    stripeCustomerId: captured.stripeCustomerId,
    sourceSubscriptionId: captured.operation.sourceSubscriptionId!,
    sourceItemId: captured.fact.itemId,
    sourcePriceId: captured.fact.priceId,
    boundary: captured.fact.boundary,
  } satisfies PaidTransitionContext;
  const facts = yield* cancelCrossCurrencySource(
    { ...options, operationId, stripe: connection.stripe },
    context,
  );
  if (
    facts.kind !== "crossCurrencyCancellation" ||
    facts.boundary !== captured.fact.boundary ||
    facts.sourceCancellation.boundary !== captured.fact.boundary ||
    (facts.sourceCancellation.kind === "ended" &&
      facts.sourceCancellation.endedAt !== captured.fact.boundary) ||
    (captured.source.endedAt !== null &&
      (facts.sourceCancellation.kind !== "ended" ||
        captured.source.endedAt?.getTime() !== captured.fact.boundary * 1000))
  ) {
    return yield* uncertainCheckout("The original source period-end cancellation is unconfirmed.");
  }
  return {
    captured,
    observation,
    cancelAtPeriodEnd: facts.subscription.cancel_at_period_end,
    request: facts.request,
    verifiedAt: yield* DateTime.nowAsDate,
  };
});

// @lat: [[stripe#Remote execution and local acceptance]]
// The admitted invocation starts payment. Native SDK retries share these
// local parameters, key, and transport cutoff; reentry does not rebuild them.
// The SDK Promise cannot be canceled. Keep admission active until its response
// and monotonic checkpoint settle so runtime close cannot release storage early.
const createInitialPurchase = Effect.fnUntraced(function* (
  options: CheckoutOptions,
  operationId: string,
  connection: Effect.Success<ReturnType<typeof connectStripeCustomer>>,
  invocation: Parameters<PurchaseIntegration<SynzaError>["continuePurchase"]>[1] & {
    readonly successUrl: string;
    readonly cancelUrl: string;
  },
) {
  const state = yield* loadPurchase(options, operationId);
  const request = state.request;
  yield* Effect.try({
    try: () => assertOperationScope(state.operation, connection),
    catch: () => checkoutError("The original operation scope differs."),
  });
  if (state.operation.outcome === "accepted") return { kind: "accepted" as const };
  if (state.customer.removalId !== null || state.operation.outcome !== "unresolved")
    return yield* uncertainCheckout("Initial purchase is closed.");
  if (!state.stripeCustomerId || !state.target.currency)
    return yield* uncertainCheckout("Initial purchase inputs are unavailable.");
  if (state.operation.checkoutSessionId || state.operation.subscriptionId)
    return yield* recoverInitialPurchase(options, operationId, connection);
  const card =
    state.sourceVersion?.amountMinor == null
      ? yield* eligibleDefaultCard(connection, state.stripeCustomerId)
      : undefined;
  const metadata = {
    synza_operation_id: operationId,
    synza_plan_version_id: state.operation.planVersionId,
    synza_request_id: request.requestId,
    synza_product_id: state.mapping.stripeProductId!,
  };
  const parameters = card
    ? ({
        customer: state.stripeCustomerId,
        currency: state.target.currency,
        items: [{ price: state.mapping.stripePriceId!, quantity: 1 }],
        collection_method: "charge_automatically",
        payment_behavior: "allow_incomplete",
        payment_settings: { payment_method_types: ["card"] },
        default_payment_method: card,
        metadata: { ...metadata, synza_transition_step: "createSubscription" },
      } satisfies Stripe.SubscriptionCreateParams)
    : ({
        mode: "subscription",
        customer: state.stripeCustomerId,
        currency: state.target.currency,
        allowed_payment_method_types: ["card"],
        adaptive_pricing: { enabled: false },
        allow_promotion_codes: false,
        client_reference_id: operationId,
        line_items: [{ price: state.mapping.stripePriceId!, quantity: 1 }],
        success_url: invocation.successUrl,
        cancel_url: invocation.cancelUrl,
        metadata,
        subscription_data: { metadata },
      } satisfies Stripe.Checkout.SessionCreateParams);
  const current = yield* checkoutTransaction(options, (tx) =>
    readCheckoutOwnership(tx, options.tables, operationId),
  );
  if (current.operation.outcome === "accepted") return { kind: "accepted" as const };
  if (
    current.operation.outcome !== "unresolved" ||
    current.customer.removalId !== null ||
    !sameInitialPurchaseIdentity(current.request, request) ||
    current.stripeCustomerId !== state.stripeCustomerId
  )
    return yield* uncertainCheckout("Initial purchase eligibility changed.");
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig, {
    firstAttemptAt: yield* DateTime.nowAsDate,
  });
  const requestOptions = { ...stripeRequestOptions, idempotencyKey: request.requestId };
  if (card) {
    const subscription = yield* stripeRead(() =>
      stripe.subscriptions.create(parameters as Stripe.SubscriptionCreateParams, requestOptions),
    );
    if (resourceId(subscription.default_payment_method) !== card)
      return yield* uncertainCheckout("Stripe returned an inconsistent default card.");
    yield* checkpointCreation(options, operationId, request, subscription);
    return { kind: "direct" as const, subscriptionId: subscription.id };
  }
  const session = yield* stripeRead(() =>
    stripe.checkout.sessions.create(
      parameters as Stripe.Checkout.SessionCreateParams,
      requestOptions,
    ),
  );
  if (
    !matchesSession(session, state, request) ||
    session.success_url !== invocation.successUrl ||
    session.cancel_url !== invocation.cancelUrl
  ) {
    return yield* uncertainCheckout("Stripe returned an inconsistent Checkout.");
  }
  yield* checkpointSession(options, operationId, request, session);
  return { kind: "checkout" as const, session };
}, Effect.uninterruptible);

function matchesSession(
  session: Stripe.Checkout.Session,
  state: Effect.Success<ReturnType<typeof readCheckoutPurchase>>,
  request: InitialPurchaseIdentity,
) {
  return Boolean(
    matchesSessionOwnership(session, state, request) &&
    session.metadata?.[productMetadataKey] === state.mapping.stripeProductId &&
    session.currency === state.target.currency &&
    session.payment_method_types?.length === 1 &&
    session.payment_method_types[0] === "card",
  );
}

function matchesSessionOwnership(
  session: Stripe.Checkout.Session,
  state: Effect.Success<ReturnType<typeof readCheckoutOwnership>>,
  request: InitialPurchaseIdentity,
) {
  return Boolean(
    session.id &&
    session.object === "checkout.session" &&
    session.mode === "subscription" &&
    session.livemode === state.operation.livemode &&
    resourceId(session.customer) === state.stripeCustomerId &&
    session.client_reference_id === state.operation.id &&
    session.metadata?.[operationMetadataKey] === state.operation.id &&
    session.metadata?.[versionMetadataKey] === state.operation.planVersionId &&
    session.metadata?.[requestMetadataKey] === request.requestId &&
    (state.operation.checkoutSessionId === null ||
      state.operation.checkoutSessionId === session.id) &&
    (state.operation.subscriptionId === null ||
      resourceId(session.subscription) === undefined ||
      state.operation.subscriptionId === resourceId(session.subscription)),
  );
}

const checkpointSession = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  request: InitialPurchaseIdentity,
  session: Stripe.Checkout.Session,
) {
  yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutOwnership(tx, options.tables, operationId);
      const current = state.request;
      if (state.operation.outcome === "accepted") {
        if (
          state.operation.checkoutSessionId !== session.id ||
          (resourceId(session.subscription) !== undefined &&
            state.operation.subscriptionId !== resourceId(session.subscription)) ||
          current.requestId !== request.requestId
        )
          return yield* uncertainCheckout("The accepted Checkout result differs.");
        return;
      }
      if (
        state.operation.outcome !== "unresolved" ||
        !sameInitialPurchaseIdentity(current, request) ||
        !matchesSessionOwnership(session, state, current)
      ) {
        return yield* uncertainCheckout("Checkout completion does not match its original request.");
      }
      if (
        state.operation.checkoutSessionId !== null &&
        state.operation.checkoutSessionId !== session.id
      ) {
        return yield* uncertainCheckout("The purchase has multiple Checkout results.");
      }
      const subscriptionId = resourceId(session.subscription) ?? null;
      if (
        state.operation.subscriptionId !== null &&
        subscriptionId !== null &&
        state.operation.subscriptionId !== subscriptionId
      ) {
        return yield* uncertainCheckout("The original provider Subscription is inconsistent.");
      }
      yield* tx.update(options.tables.synza_stripe_subscription, state.operation.stripeId, {
        checkoutSessionId: session.id,
        ...(subscriptionId !== null ? { subscriptionId } : {}),
      });
    }),
  );
});

const recoverCheckout = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  request: InitialPurchaseIdentity,
  stripe: Stripe,
) {
  const state = yield* checkoutTransaction(options, (tx) =>
    readCheckoutOwnership(tx, options.tables, operationId),
  );
  const purchase =
    state.customer.removalId === null ? yield* loadPurchase(options, operationId) : undefined;
  if (!state.stripeCustomerId)
    return yield* uncertainCheckout("The original Customer is unavailable.");
  const sessionId = state.operation.checkoutSessionId;
  let session: Stripe.Checkout.Session | undefined;
  if (sessionId) {
    session = yield* stripeRead(() =>
      stripe.checkout.sessions.retrieve(sessionId, {}, stripeRequestOptions),
    );
  } else {
    const matches: Stripe.Checkout.Session[] = [];
    // Scan this Customer's complete history: local-clock bounds cannot safely
    // exclude an original response lost under provider clock skew.
    yield* stripeRead(async () => {
      for await (const candidate of customerPages((starting_after) =>
        stripe.checkout.sessions.list(
          {
            customer: state.stripeCustomerId!,
            limit: 100,
            starting_after,
          },
          stripeRequestOptions,
        ),
      )) {
        if (candidate.metadata?.[requestMetadataKey] === request.requestId) matches.push(candidate);
      }
    });
    if (matches.length > 1)
      return yield* uncertainCheckout("Multiple Checkout Sessions match the original request.");
    session = matches[0];
  }
  if (session) {
    if (
      !(purchase
        ? matchesSession(session, purchase, request)
        : matchesSessionOwnership(session, state, request))
    )
      return yield* uncertainCheckout("Recovered Checkout is inconsistent.");
    yield* checkpointSession(options, operationId, request, session);
  }
  return session;
});

const closeUnpaidCheckout = Effect.fnUntraced(function* (
  options: CheckoutOptions,
  operationId: string,
  original: InitialPurchaseIdentity,
  session: Stripe.Checkout.Session,
) {
  yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutPurchase(tx, options.tables, operationId);
      if (
        state.operation.outcome !== "unresolved" ||
        state.operation.checkoutSessionId !== session.id ||
        !sameInitialPurchaseIdentity(state.request, original) ||
        !matchesSession(session, state, state.request) ||
        session.status !== "expired" ||
        session.subscription !== null ||
        session.payment_status !== "unpaid"
      )
        return yield* uncertainCheckout("Unpaid Checkout closure is unconfirmed.");
      const now = yield* DateTime.nowAsDate;
      yield* completePurchase(tx, options.tables, operationId, {
        now,
        providerFacts: makePurchaseFacts(options.tables),
        evidence: {
          kind: "closed",
          customerRowId: state.customer.id,
          planVersionId: state.operation.planVersionId,
          sourceAssignmentId: state.operation.sourceAssignmentId,
          verifiedAt: now,
          reason: "EXPIRED_UNPAID_CHECKOUT",
        },
      });
    }),
  );
});

type CheckoutNotificationOptions = PurchaseExecutionConfig & {
  readonly tables: PaidPurchaseTables & WebhookTables & SubscriptionReadTables;
  readonly on?: SubscriptionCallbacks | undefined;
};
const unknownNotification = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Checkout completion requires original purchase evidence.",
  });
const readNotificationBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: CheckoutNotificationOptions,
  input: Extract<WebhookProcessingInput, { kind: "checkoutCompleted" }>,
) {
  const state = yield* readCheckoutOwnership(tx, options.tables, input.operationId);
  if (
    state.operation.planVersionId !== input.planVersionId ||
    state.stripeCustomerId !== input.stripeCustomerId ||
    state.request.requestId !== input.metadataRequestId ||
    state.request.accountId !== input.accountId ||
    state.request.livemode !== input.livemode ||
    (state.operation.checkoutSessionId !== null &&
      state.operation.checkoutSessionId !== input.checkoutSessionId) ||
    (state.operation.subscriptionId !== null &&
      state.operation.subscriptionId !== input.subscriptionId) ||
    (state.operation.outcome === "accepted" &&
      (state.operation.checkoutSessionId !== input.checkoutSessionId ||
        state.operation.subscriptionId !== input.subscriptionId)) ||
    (state.operation.outcome !== "unresolved" && state.operation.outcome !== "accepted")
  )
    return yield* Effect.fail(unknownNotification());
  return state;
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Continue the original paid start. Receipt completion shares its local acceptance.
export const consumeCheckoutCompleted = Effect.fnUntraced(function* (
  options: CheckoutNotificationOptions,
  claim: { readonly eventRowId: string; readonly claimId: string },
  input: Extract<WebhookProcessingInput, { kind: "checkoutCompleted" }>,
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const binding = yield* checkoutTransaction(options, (tx) =>
    readNotificationBinding(tx, options, input),
  );
  const removalId = binding.customer.removalId;
  if (removalId !== null)
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Customer removal is in progress.",
      }),
    );
  let accept:
    | Extract<
        Effect.Success<ReturnType<typeof prepareCheckoutActivation>>,
        { kind: "ready" }
      >["accept"]
    | undefined;
  if (binding.operation.outcome !== "accepted") {
    const connection = yield* connectStripeCustomer(options).pipe(
      Effect.mapError(publicBillingError),
    );
    if (connection.accountId !== input.accountId || connection.livemode !== input.livemode)
      return yield* Effect.fail(unknownNotification());
    const session = yield* Effect.tryPromise({
      try: async () => {
        const session = await connection.stripe.checkout.sessions.retrieve(
          input.checkoutSessionId,
          {},
          stripeRequestOptions,
        );
        if (
          session.id !== input.checkoutSessionId ||
          resourceId(session.subscription) !== input.subscriptionId
        )
          throw unknownNotification();
        return session;
      },
      catch: unknownNotification,
    });
    const prepared = yield* prepareCheckoutActivation(
      options,
      yield* loadPurchase(options, binding.operation.id),
      binding.request,
      session,
      connection,
    );
    if (prepared.kind !== "ready") return yield* Effect.fail(unknownNotification());
    accept = prepared.accept;
  }
  const accepted = yield* billingTransaction(options.db, (tx) =>
    acceptWebhookClaim(tx, options.tables, claim, input, (tx) =>
      Effect.gen(function* () {
        const current = yield* readNotificationBinding(tx, options, input);
        if (
          current.customer.id !== binding.customer.id ||
          current.customer.removalId !== removalId ||
          !sameInitialPurchaseIdentity(current.request, binding.request) ||
          (binding.operation.checkoutSessionId !== null &&
            current.operation.checkoutSessionId !== binding.operation.checkoutSessionId)
        )
          return yield* Effect.fail(unknownNotification());
        const result = accept ? yield* accept(tx) : undefined;
        return { changed: result?.changed ?? false };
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
});

export type CheckoutRecoveryOptions = PurchaseExecutionConfig & {
  readonly tables: PurchaseTables;
};

export const checkoutError = (message: string) =>
  new SynzaError({ code: "OUTCOME_UNKNOWN", message });
export const uncertainCheckout = (message: string) => Effect.fail(checkoutError(message));

const sameInitialPurchaseIdentity = (
  left: InitialPurchaseIdentity,
  right: InitialPurchaseIdentity,
) =>
  left.requestId === right.requestId &&
  left.accountId === right.accountId &&
  left.livemode === right.livemode;

export function checkoutTransaction<A, E>(
  options: Pick<PurchaseExecutionConfig, "db">,
  body: (tx: JazzTransaction) => Effect.Effect<A, E>,
) {
  return billingTransaction(options.db, body).pipe(Effect.mapError(publicBillingError));
}

// @lat: [[purchases#Reentry and replay]]
// Sender recovery reads identity only; missing historical terms cannot block it.
export const readCheckoutOwnership = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operationId: string,
) {
  const { operation, customer } = yield* readPurchaseActionOwner(tx, tables, operationId);
  return {
    operation,
    customer,
    stripeCustomerId: operation.stripeCustomerId,
    request: yield* initialPurchaseIdentity(operation),
  };
});

export const readCheckoutPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  operationId: string,
) {
  const { operations, assignments, versions } = yield* readPurchaseState(tx, tables, {
    id: operationId,
  });
  const operation = operations[0];
  if (operations.length !== 1 || !operation || operation.requestedTransition !== "selectPlan")
    return yield* uncertainCheckout("The original purchase linkage is invalid.");
  const customers = yield* tx.all(tables.synza_customers.where({ id: operation.customerId }));
  const customer = customers[0];
  if (customers.length !== 1 || !customer)
    return yield* uncertainCheckout("The original purchase linkage is invalid.");
  yield* checkOperationCorrelation(operation);
  const mappings = yield* tx.all(
    tables.synza_stripe_product.where({ planVersionId: operation.planVersionId }),
  );
  const mapping = mappings[0];
  if (
    mappings.length !== 1 ||
    !mapping?.mappingVerifiedAt ||
    !mapping.stripePriceId ||
    !mapping.stripeProductId ||
    (operation.accountId !== null &&
      mapping.publicationScope !== `${operation.accountId}:${operation.livemode}`)
  )
    return yield* uncertainCheckout("The exact version mapping is unavailable.");
  const target = versions.find((row) => row.id === operation.planVersionId);
  if (!target) return yield* uncertainCheckout("The original purchase linkage is invalid.");
  if (
    target.amountMinor === null ||
    target.currency === null ||
    target.billingInterval === null ||
    target.taxTreatment === null ||
    target.publishedAt === null
  )
    return yield* uncertainCheckout("The captured paid Plan terms are unavailable.");
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  const sourceVersion = versions.find((row) => row.id === source?.planVersionId);
  if (
    operation.sourceAssignmentId !== null &&
    (!source ||
      !sourceVersion ||
      (sourceVersion.amountMinor !== null &&
        (!operation.sourceSubscriptionId ||
          sourceVersion.planId === target.planId ||
          sourceVersion.currency === null ||
          sourceVersion.currency === target.currency)))
  )
    return yield* uncertainCheckout("This purchase requires an unsupported paid replacement.");
  if (operation.requestedPlanId !== target.planId)
    return yield* uncertainCheckout("Captured purchase intent does not match its Plan version.");
  return {
    customer,
    stripeCustomerId: operation.stripeCustomerId,
    request: yield* initialPurchaseIdentity(operation),
    operation,
    target,
    source,
    sourceVersion,
    mapping,
  };
});

type DirectOptions = PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables };
type Connection = Effect.Success<ReturnType<typeof connectStripeCustomer>>;
const unknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "The original saved-card purchase is unconfirmed.",
  });

const checkAcceptedPurchase = Effect.fnUntraced(function* (
  state: Effect.Success<ReturnType<typeof readCheckoutOwnership>>,
  identity: {
    readonly accountId: string | null;
    readonly livemode: boolean | null;
    readonly subscriptionId?: string | undefined;
    readonly stripeCustomerId?: string | undefined;
    readonly planVersionId?: string | undefined;
    readonly request?: InitialPurchaseIdentity | undefined;
    readonly metadataRequestId?: string | null | undefined;
    readonly requestKey?: string | null | undefined;
    readonly type?: string | undefined;
  },
) {
  const requestId = yield* Effect.try({
    try: () => purchaseActionRequestId(state.operation, "create"),
    catch: unknown,
  });
  if (
    state.operation.outcome !== "accepted" ||
    !state.operation.subscriptionId ||
    !state.stripeCustomerId ||
    state.operation.accountId !== identity.accountId ||
    state.operation.livemode !== identity.livemode ||
    (identity.subscriptionId !== undefined &&
      state.operation.subscriptionId !== identity.subscriptionId) ||
    (identity.stripeCustomerId !== undefined &&
      state.stripeCustomerId !== identity.stripeCustomerId) ||
    (identity.planVersionId !== undefined &&
      state.operation.planVersionId !== identity.planVersionId) ||
    (identity.request &&
      (identity.request.requestId !== requestId ||
        !sameInitialPurchaseIdentity(state.request, identity.request))) ||
    (identity.metadataRequestId != null && identity.metadataRequestId !== requestId) ||
    (identity.type === "customer.subscription.created" &&
      identity.requestKey !== undefined &&
      identity.requestKey !== requestId)
  )
    return yield* Effect.fail(unknown());
});

// @lat: [[purchases#Reentry and replay]]
// Accepted replay uses native bindings, not retired request inputs or current
// source eligibility. Recheck those same bindings in the caller's transaction.
const acceptedReplay = (
  options: CheckoutRecoveryOptions,
  state: Effect.Success<ReturnType<typeof readCheckoutOwnership>>,
) =>
  Effect.fnUntraced(function* (tx: JazzTransaction): Effect.fn.Return<
    {
      readonly changed: boolean;
      readonly result: SubscribeResult;
      readonly invoiceProjectionWritten: boolean;
      readonly closed?: boolean | undefined;
    },
    SynzaError | JazzError
  > {
    const current = yield* readCheckoutOwnership(tx, options.tables, state.operation.id);
    if (current.customer.id !== state.customer.id) return yield* Effect.fail(unknown());
    if (
      !state.operation.accountId ||
      state.operation.livemode === null ||
      !state.operation.subscriptionId ||
      !state.stripeCustomerId
    )
      return yield* Effect.fail(unknown());
    yield* checkAcceptedPurchase(current, {
      accountId: state.operation.accountId,
      livemode: state.operation.livemode,
      subscriptionId: state.operation.subscriptionId,
      stripeCustomerId: state.stripeCustomerId,
      planVersionId: state.operation.planVersionId,
      request: state.request,
    });
    return { changed: false, result: acceptedResult, invoiceProjectionWritten: false };
  });

// @lat: [[billingReads#Financial responsibilities]]
// Saved-method summaries do not identify the default card. Verify the live
// Customer and its default method in the bound account and mode before admission.
export const eligibleDefaultCard = Effect.fnUntraced(function* (
  connection: Connection,
  stripeCustomerId: string,
) {
  const customer = yield* stripeRead(() =>
    connection.stripe.customers.retrieve(stripeCustomerId, {}, stripeRequestOptions),
  );
  if (
    customer.id !== stripeCustomerId ||
    customer.deleted ||
    customer.livemode !== connection.livemode
  )
    return yield* Effect.fail(unknown());
  const methodId = resourceId(customer.invoice_settings.default_payment_method);
  if (!methodId) return undefined;
  const method = yield* stripeRead(() =>
    connection.stripe.paymentMethods.retrieve(methodId, {}, stripeRequestOptions),
  );
  if (
    method.id !== methodId ||
    method.livemode !== connection.livemode ||
    resourceId(method.customer) !== stripeCustomerId
  )
    return yield* Effect.fail(unknown());
  if (method.type !== "card" || !method.card) return undefined;
  const now = yield* DateTime.nowAsDate;
  if (
    !Number.isSafeInteger(method.card.exp_month) ||
    !Number.isSafeInteger(method.card.exp_year) ||
    method.card.exp_month < 1 ||
    method.card.exp_month > 12
  )
    return yield* Effect.fail(unknown());
  if (Date.UTC(method.card.exp_year, method.card.exp_month) <= now.getTime()) return undefined;
  return method.id;
});

function matchesCreation(
  subscription: Stripe.Subscription,
  state: Effect.Success<ReturnType<typeof readCheckoutOwnership>>,
  request: InitialPurchaseIdentity,
) {
  return (
    subscription.object === "subscription" &&
    !!subscription.id &&
    subscription.livemode === request.livemode &&
    resourceId(subscription.customer) === state.stripeCustomerId &&
    subscription.collection_method === "charge_automatically" &&
    subscription.metadata?.[operationMetadataKey] === state.operation.id &&
    subscription.metadata[versionMetadataKey] === state.operation.planVersionId &&
    subscription.metadata[requestMetadataKey] === request.requestId &&
    (state.operation.subscriptionId === null || state.operation.subscriptionId === subscription.id)
  );
}

// Bind only after verifying original execution through a response or correlated
// event. Mutable metadata from a GET alone cannot establish execution.
const checkpointCreation = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  original: InitialPurchaseIdentity,
  subscription: Stripe.Subscription,
) {
  yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutOwnership(tx, options.tables, operationId);
      if (state.operation.outcome === "accepted") {
        yield* checkAcceptedPurchase(state, {
          accountId: original.accountId,
          livemode: original.livemode,
          subscriptionId: subscription.id,
          stripeCustomerId: resourceId(subscription.customer),
          request: original,
        });
        if (
          subscription.object !== "subscription" ||
          subscription.livemode !== original.livemode ||
          resourceId(subscription.customer) !== state.stripeCustomerId ||
          subscription.metadata?.[operationMetadataKey] !== operationId ||
          subscription.metadata[versionMetadataKey] !== state.operation.planVersionId ||
          subscription.metadata[requestMetadataKey] !== original.requestId
        )
          return yield* Effect.fail(unknown());
        return;
      }
      if (
        state.operation.outcome !== "unresolved" ||
        state.operation.checkoutSessionId !== null ||
        !sameInitialPurchaseIdentity(state.request, original) ||
        !matchesCreation(subscription, state, state.request)
      )
        return yield* Effect.fail(unknown());
      yield* tx.update(options.tables.synza_stripe_subscription, state.operation.stripeId, {
        subscriptionId: subscription.id,
      });
    }),
  );
});

export const recoverDirectCreation = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  connection: Connection,
) {
  const state = yield* checkoutTransaction(options, (tx) =>
    readCheckoutOwnership(tx, options.tables, operationId),
  );
  if (state.operation.outcome === "accepted") {
    yield* checkAcceptedPurchase(state, connection);
    return state.operation.subscriptionId!;
  }
  const request = state.request;
  if (
    state.operation.outcome !== "unresolved" ||
    state.operation.checkoutSessionId !== null ||
    request.accountId !== connection.accountId ||
    request.livemode !== connection.livemode
  )
    return yield* Effect.fail(unknown());
  if (state.operation.subscriptionId) return state.operation.subscriptionId;
  const matches = yield* stripeRead(async () => {
    const subscriptions: Stripe.Subscription[] = [];
    // Stripe retains events for a limited window. Absence does not prove failure.
    for await (const event of connection.stripe.events.list(
      { type: "customer.subscription.created", limit: 100 },
      stripeRequestOptions,
    )) {
      if (
        event.type === "customer.subscription.created" &&
        event.livemode === connection.livemode &&
        event.request?.idempotency_key === request.requestId
      )
        subscriptions.push(event.data.object);
    }
    return subscriptions;
  });
  if (matches.length > 1) return yield* Effect.fail(unknown());
  const created = matches[0];
  if (!created) return undefined;
  yield* checkpointCreation(options, operationId, request, created);
  return created.id;
});

const recoverInitialPurchase = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  connection: Connection,
) {
  const state = yield* checkoutTransaction(options, (tx) =>
    readCheckoutOwnership(tx, options.tables, operationId),
  );
  if (state.operation.outcome === "accepted") return { kind: "accepted" as const };
  if (
    state.operation.outcome !== "unresolved" ||
    state.operation.accountId !== connection.accountId ||
    state.operation.livemode !== connection.livemode
  )
    return yield* Effect.fail(unknown());
  // A native result binding records causal progress. Discovery resolves unknown
  // identity across both routes; a missing Checkout ID alone does not select one.
  if (
    state.operation.subscriptionId &&
    !state.operation.checkoutSessionId &&
    !state.operation.sourceSubscriptionId
  )
    return { kind: "direct" as const, subscriptionId: state.operation.subscriptionId };
  const session = yield* recoverCheckout(options, operationId, state.request, connection.stripe);
  if (session) return { kind: "checkout" as const, session };
  // Paid-source replacement follows Checkout verification and source cancellation.
  if (state.operation.sourceSubscriptionId) return undefined;
  const subscriptionId = yield* recoverDirectCreation(options, operationId, connection);
  return subscriptionId ? { kind: "direct" as const, subscriptionId } : undefined;
});

// @lat: [[stripeExecution#Completion and recovery]]
// Notifications verify the retained purchase and its original payment route.
export const prepareInitialPurchase = Effect.fnUntraced(function* (
  options: DirectOptions,
  operationId: string,
  expected?: {
    readonly subscriptionId: string;
    readonly stripeCustomerId: string;
    readonly planVersionId: string;
    readonly accountId: string;
    readonly livemode: boolean;
    readonly type?: string | undefined;
    readonly metadataRequestId?: string | null | undefined;
    readonly requestKey?: string | null | undefined;
  },
  invoiceId?: string,
) {
  const ownership = yield* checkoutTransaction(options, (tx) =>
    readCheckoutOwnership(tx, options.tables, operationId),
  );
  if (ownership.operation.outcome === "accepted") {
    if (expected) yield* checkAcceptedPurchase(ownership, expected);
    return {
      accept: acceptedReplay(options, ownership),
      invoiceObservation: { kind: "unobserved" as const },
    };
  }
  const connection = yield* connectStripeCustomer(options).pipe(
    Effect.mapError(publicBillingError),
  );
  if (
    expected &&
    (connection.accountId !== expected.accountId || connection.livemode !== expected.livemode)
  )
    return yield* Effect.fail(unknown());
  const original = ownership.request;
  let observedCreation: Stripe.Subscription | undefined;
  if (
    !ownership.operation.subscriptionId &&
    !ownership.operation.checkoutSessionId &&
    !ownership.operation.sourceSubscriptionId &&
    expected &&
    (expected.type === "customer.subscription.created" || expected.type === "invoice.paid") &&
    expected.requestKey === original.requestId &&
    expected.metadataRequestId === original.requestId &&
    original.accountId === expected.accountId &&
    original.livemode === expected.livemode &&
    expected.stripeCustomerId === ownership.stripeCustomerId &&
    expected.planVersionId === ownership.operation.planVersionId
  ) {
    // The verified immutable event identifies execution of this exact create.
    // A later GET supplies missing result fields, not the causal proof.
    observedCreation = yield* stripeRead(() =>
      connection.stripe.subscriptions.retrieve(expected.subscriptionId, {}, stripeRequestOptions),
    );
    yield* checkpointCreation(options, operationId, original, observedCreation);
  }
  const recovered = yield* recoverInitialPurchase(options, operationId, connection);
  if (!recovered) return yield* Effect.fail(unknown());
  if (recovered.kind === "checkout") {
    const state = yield* loadPurchase(options, operationId);
    if (
      expected &&
      (resourceId(recovered.session.subscription) !== expected.subscriptionId ||
        state.stripeCustomerId !== expected.stripeCustomerId ||
        state.operation.planVersionId !== expected.planVersionId ||
        (expected.metadataRequestId != null &&
          expected.metadataRequestId !== state.request.requestId))
    )
      return yield* Effect.fail(unknown());
    const prepared = yield* prepareCheckoutActivation(
      options,
      state,
      state.request,
      recovered.session,
      connection,
      invoiceId,
      expected !== undefined,
    );
    if (prepared.kind !== "ready") return yield* Effect.fail(unknown());
    return {
      accept: prepared.accept,
      invoiceObservation: prepared.invoiceObservation,
    };
  }
  const recoveredSubscriptionId =
    recovered.kind === "direct" ? recovered.subscriptionId : undefined;
  const prepared = yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const current = yield* readCheckoutOwnership(tx, options.tables, operationId);
      if (current.operation.outcome === "accepted")
        return { accepted: true as const, state: current };
      return {
        accepted: false as const,
        state: yield* readCheckoutPurchase(tx, options.tables, operationId),
      };
    }),
  );
  if (prepared.state.customer.id !== ownership.customer.id) return yield* Effect.fail(unknown());
  if (prepared.accepted) {
    yield* checkAcceptedPurchase(prepared.state, {
      ...connection,
      subscriptionId: recoveredSubscriptionId,
      stripeCustomerId: ownership.stripeCustomerId ?? undefined,
      planVersionId: ownership.operation.planVersionId,
      request: original,
    });
    if (expected) yield* checkAcceptedPurchase(prepared.state, expected);
    return {
      accept: acceptedReplay(options, prepared.state),
      invoiceObservation: { kind: "unobserved" as const },
    };
  }
  const state = prepared.state;
  const { operation, target, mapping, stripeCustomerId } = state;
  if (
    state.customer.removalId !== null ||
    operation.outcome !== "unresolved" ||
    state.sourceVersion?.amountMinor != null ||
    operation.checkoutSessionId !== null ||
    operation.accountId !== connection.accountId ||
    operation.livemode !== connection.livemode ||
    !operation.subscriptionId ||
    !stripeCustomerId ||
    !target.currency ||
    !target.billingInterval ||
    !target.taxTreatment ||
    target.amountMinor === null ||
    !mapping.stripeProductId ||
    !mapping.stripePriceId ||
    (expected &&
      (operation.subscriptionId !== expected.subscriptionId ||
        stripeCustomerId !== expected.stripeCustomerId ||
        operation.planVersionId !== expected.planVersionId ||
        (expected.metadataRequestId != null &&
          expected.metadataRequestId !== state.request.requestId) ||
        (expected.type === "customer.subscription.created" &&
          expected.requestKey !== undefined &&
          expected.requestKey !== state.request.requestId)))
  )
    return yield* Effect.fail(unknown());
  const subscriptionId = operation.subscriptionId;
  const subscription =
    observedCreation ??
    (yield* stripeRead(() =>
      connection.stripe.subscriptions.retrieve(subscriptionId, {}, stripeRequestOptions),
    ));
  if (
    subscription.id !== operation.subscriptionId ||
    subscription.livemode !== connection.livemode ||
    resourceId(subscription.customer) !== stripeCustomerId ||
    subscription.collection_method !== "charge_automatically" ||
    subscription.metadata?.[operationMetadataKey] !== operationId ||
    subscription.metadata[versionMetadataKey] !== operation.planVersionId ||
    subscription.metadata[requestMetadataKey] !== state.request.requestId ||
    subscription.metadata[productMetadataKey] !== mapping.stripeProductId
  )
    return yield* Effect.fail(unknown());
  const now = yield* DateTime.nowAsDate;
  const observation =
    subscription.status === "incomplete_expired"
      ? undefined
      : yield* observeInitialPayment(
          options,
          state,
          connection,
          { subscription, items: yield* readSubscriptionItems(connection.stripe, subscription) },
          { kind: "directInitial", subscriptionId, livemode: connection.livemode, invoiceId },
          invoiceId,
        );
  const evidence = observation?.evidence;
  let expiredUnpaid = false;
  if (subscription.status === "incomplete_expired") {
    const invoices = yield* completeListEffect(() =>
      connection.stripe.invoices.list(
        { subscription: subscription.id, limit: 100 },
        stripeRequestOptions,
      ),
    ).pipe(Effect.mapError(unknown));
    expiredUnpaid =
      invoices.length === 1 &&
      invoices.every(
        (invoice) =>
          invoice.id === resourceId(subscription.latest_invoice) &&
          invoice.livemode === connection.livemode &&
          resourceId(invoice.customer) === stripeCustomerId &&
          resourceId(invoice.parent?.subscription_details?.subscription) === subscription.id &&
          invoice.status === "void" &&
          invoice.amount_paid === 0,
      );
    if (!expiredUnpaid) return yield* Effect.fail(unknown());
  }
  if (expected && !evidence && !expiredUnpaid) return yield* Effect.fail(unknown());
  const continuationId = resourceId(subscription.latest_invoice);
  const continuation =
    !evidence && !expiredUnpaid
      ? yield* invoiceContinuation(
          observation?.settlementId === continuationId
            ? (observation?.settlement.invoice ?? null)
            : continuationId
              ? yield* stripeRead(() =>
                  connection.stripe.invoices.retrieve(continuationId, {}, stripeRequestOptions),
                )
              : null,
          {
            invoiceId: continuationId,
            stripeCustomerId,
            subscriptionId: subscription.id,
            livemode: connection.livemode,
          },
        )
      : undefined;
  const accept = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const ownership = yield* readCheckoutOwnership(tx, options.tables, operationId);
    if (ownership.operation.outcome === "accepted") {
      if (ownership.customer.id !== state.customer.id) return yield* Effect.fail(unknown());
      yield* checkAcceptedPurchase(ownership, {
        ...connection,
        subscriptionId: subscription.id,
        stripeCustomerId,
        planVersionId: operation.planVersionId,
        request: state.request,
      });
      if (expected) yield* checkAcceptedPurchase(ownership, expected);
      return { changed: false, result: acceptedResult, invoiceProjectionWritten: false };
    }
    const current = yield* readCheckoutPurchase(tx, options.tables, operationId);
    if (
      current.customer.removalId !== null ||
      !Equal.equals(current.operation, operation) ||
      !Equal.equals(current.target, target) ||
      !Equal.equals(current.mapping, mapping) ||
      current.stripeCustomerId !== stripeCustomerId
    )
      return yield* Effect.fail(unknown());
    if (expiredUnpaid) {
      yield* completePurchase(tx, options.tables, operationId, {
        now: yield* DateTime.nowAsDate,
        providerFacts: makePurchaseFacts(options.tables),
        evidence: {
          kind: "closed",
          customerRowId: current.customer.id,
          planVersionId: operation.planVersionId,
          sourceAssignmentId: operation.sourceAssignmentId,
          verifiedAt: now,
          reason: "EXPIRED_UNPAID_SUBSCRIPTION",
        },
      });
      yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
        status: "incomplete_expired",
      });
      return {
        changed: false,
        invoiceProjectionWritten: false,
        closed: true,
        result: {
          status: "pending",
          paymentUrl: null,
          requiredAction: null,
        } satisfies SubscribeResult,
      };
    }
    if (!evidence?.appliedTerms) return { ...continuation!, invoiceProjectionWritten: false };
    if (evidence.status !== "active") return yield* Effect.fail(unknown());
    const accepted = yield* acceptPaid(
      tx,
      options.tables,
      current.operation,
      {
        ...evidence,
        appliedTerms: evidence.appliedTerms,
      },
      connection,
      { kind: "direct" },
    );
    return accepted;
  });
  return {
    accept,
    invoiceObservation: observation?.invoiceObservation ?? { kind: "unobserved" as const },
  };
});
