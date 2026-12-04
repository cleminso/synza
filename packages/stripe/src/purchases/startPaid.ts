import { DateTime, Effect } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { CustomerError } from "synza/customer";
import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  resolveDestinations,
  type PurchaseIntegration,
  type SubscribeResult,
  PurchaseError,
  notifySubscriptionChange,
  type SubscriptionCallbacks,
} from "synza/subscription";

import { connectStripeCustomer, customerPages, readAssociation } from "#customers/association.ts";
import { synchronizeCustomer } from "#customers/synchronize.ts";
import { readInvoiceRevision } from "#invoices/projection.ts";
import { writeInvoiceProjection } from "#invoices/projection.ts";
import { makeStripeClient } from "#provider/client.ts";
import { isWithinStripeRetryWindow, stripeRequestOptions } from "#provider/requestPolicy.ts";
import { resourceId } from "#provider/resources.ts";
import {
  continuePaidTransition,
  type PaidTransitionContext,
} from "#purchases/changeFutureProvider.ts";
import type {
  PurchaseExecutionConfig,
  PaidPurchaseExecutionTables as PaidPurchaseTables,
} from "#purchases/execution.ts";
import {
  finishCheckoutSender,
  checkoutError,
  checkoutPageUrl,
  checkoutTransaction,
  decodeCheckoutRequest,
  operationMetadataKey,
  productMetadataKey,
  readCheckoutPurchase,
  readCheckoutOwnership,
  requestMetadataKey,
  sameCheckoutRequest,
  uncertainCheckout,
  versionMetadataKey,
  type CheckoutOptions,
  type CheckoutRecoveryOptions,
} from "#purchases/paidStartState.ts";
import { makePaidTransitionStore } from "#purchases/requests.ts";
import { type PurchaseRequest as RequestStep, readPurchaseRequest } from "#purchases/requests.ts";
import { preparePaidPurchase, readPaidPurchase } from "#purchases/sourceState.ts";
import { continueDirectPurchase, eligibleDefaultCard } from "#purchases/startDirectPaid.ts";
import { retireAcceptedAction, assertOperationScope } from "#purchases/state.ts";
import {
  purchaseActionRequestId,
  clearPurchaseAction,
  type PurchaseActionIdentity,
} from "#purchases/state.ts";
import {
  acceptAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
} from "#subscriptions/observations.ts";
import { makeSubscriptionRead, type SubscriptionReadTables } from "#subscriptions/read.ts";
import { webhookCompletionError, type WebhookProcessingFailure } from "#webhooks/inbox.ts";
import { markWebhookProcessed, readWebhookClaim, type WebhookTables } from "#webhooks/inbox.ts";
import { sameWebhookProcessingInput, type WebhookProcessingInput } from "#webhooks/input.ts";

import { invoiceContinuation } from "./paymentContinuation.ts";
import { completePurchase, purchaseCompletionStore } from "./state.ts";
import { verifyCheckoutActivation } from "./verifyPaidStart.ts";

const acceptedResult = {
  status: "accepted",
  paymentUrl: null,
  requiredAction: null,
} satisfies SubscribeResult;

const loadPurchase = (options: CheckoutRecoveryOptions, operationId: string) =>
  checkoutTransaction(options, (tx) => readCheckoutPurchase(tx, options.tables, operationId));

function stripeRead<A>(read: () => Promise<A>) {
  return Effect.tryPromise({
    try: read,
    catch: () => checkoutError("Stripe did not provide complete purchase evidence."),
  });
}

// @lat: [[purchases#Reentry and replay]]
// Only this operation's retained request can create or recover its Checkout.
// There is no new create when the response, local checkpoint, or retry window is unknown.
export const continueCheckoutPurchase = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  operationId: string,
  invocation: Parameters<PurchaseIntegration<SynzaError>["continuePurchase"]>[1],
) {
  const initial = yield* loadPurchase(options, operationId);
  if (initial.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
  if (initial.operation.outcome !== "unresolved") {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The purchase is already closed." }),
    );
  }
  yield* Effect.try({
    try: () => resolveDestinations(invocation, undefined, invocation.approvedReturnOrigins),
    catch: publicBillingError,
  });
  if (initial.sourceVersion?.amountMinor != null) {
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    yield* preparePaidPurchase(options, stripe, operationId);
  }
  if (initial.customer.removalId !== null && !initial.request) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
    );
  }
  let association = yield* checkoutTransaction(options, (tx) =>
    readAssociation(tx, options.tables, initial.customer.id),
  );
  if (!association?.stripeCustomerId) {
    if (initial.customer.removalId !== null) {
      return yield* uncertainCheckout("Customer removal awaits provider association recovery.");
    }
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
  const admission = yield* prepareCheckout(
    options,
    operationId,
    stripeCustomerId,
    connection,
    invocation,
    !initial.action &&
      !initial.operation.subscriptionId &&
      initial.sourceVersion?.amountMinor == null
      ? yield* eligibleDefaultCard(connection, stripeCustomerId)
      : undefined,
  );
  if ("direct" in admission && admission.direct)
    return yield* continueDirectPurchase(options, operationId, admission.send);
  const admittedParameters = admission.request
    ? yield* decodeCheckoutRequest(initial, admission.request)
    : undefined;
  // Recheck the admitted request, which can belong to a concurrent invocation.
  // Frozen URL approval gates navigation and sends, not completed payment recovery.
  const authorizeNavigation = admittedParameters
    ? Effect.try({
        try: () =>
          resolveDestinations(
            {
              successUrl: admittedParameters.success_url,
              cancelUrl: admittedParameters.cancel_url,
            },
            undefined,
            invocation.approvedReturnOrigins,
          ),
        catch: publicBillingError,
      })
    : uncertainCheckout("Retired Checkout has no navigation action.");
  let session: Stripe.Checkout.Session | undefined;
  if (admission.send && admission.request) {
    yield* authorizeNavigation;
    session = yield* sendCheckout(options, operationId, admission.request);
  } else if (admission.request) {
    session = yield* recoverCheckout(options, operationId, admission.request, connection.stripe);
    if (!session) {
      yield* authorizeNavigation;
      const now = yield* DateTime.nowAsDate;
      const retry = yield* claimCheckoutRetry(options, operationId, admission.request, now);
      if (retry) session = yield* sendCheckout(options, operationId, retry);
    }
  } else if (initial.operation.checkoutSessionId) {
    session = yield* stripeRead(() =>
      connection.stripe.checkout.sessions.retrieve(
        initial.operation.checkoutSessionId!,
        {},
        stripeRequestOptions,
      ),
    );
  }
  if (!session) {
    return yield* uncertainCheckout(
      "Checkout execution needs reconciliation under the original key.",
    );
  }
  const state = yield* loadPurchase(options, operationId);
  if (state.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
  const parameters = admission.request
    ? yield* decodeCheckoutRequest(state, admission.request)
    : undefined;
  if (
    !matchesSession(session, state, admission.request) ||
    (parameters && parameters.customer !== stripeCustomerId) ||
    state.operation.accountId !== connection.accountId ||
    state.operation.livemode !== connection.livemode
  )
    return yield* uncertainCheckout("Checkout does not match its captured operation.");
  if (state.customer.removalId !== null) {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
    );
  }
  if (
    session.status === "expired" &&
    session.subscription === null &&
    session.payment_status === "unpaid"
  ) {
    if (!admission.request)
      return yield* uncertainCheckout("Bound paid Checkout cannot close unpaid.");
    yield* closeUnpaidCheckout(options, operationId, admission.request, session);
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The original Checkout expired unpaid." }),
    );
  }
  if (session.status === "open") {
    yield* authorizeNavigation;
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
  if (session.status !== "complete") {
    return yield* uncertainCheckout("Checkout status is unconfirmed.");
  }
  const prepared = yield* prepareCheckoutActivation(
    options,
    operationId,
    admission.request,
    session,
    connection,
  );
  if (prepared.kind === "pending") return prepared.result;
  return yield* checkoutTransaction(options, prepared.accept);
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Command and notification completion verify target payment before continuing
// original-source cancellation. The caller fences atomic acceptance separately.
export const prepareCheckoutActivation = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  operationId: string,
  request: PurchaseActionIdentity | undefined,
  session: Stripe.Checkout.Session,
  connection: Effect.Success<ReturnType<typeof connectStripeCustomer>>,
) {
  const state = yield* loadPurchase(options, operationId);
  const stripeCustomerId = state.stripeCustomerId;
  if (!stripeCustomerId) return yield* uncertainCheckout("The Checkout Customer is unavailable.");
  if (
    (request && (!state.request || !sameCheckoutRequest(state.request, request))) ||
    (!request &&
      (!state.operation.checkoutSessionId || !state.operation.appliedSubscriptionItemId)) ||
    !matchesSession(session, state, request) ||
    session.status !== "complete" ||
    state.operation.accountId !== connection.accountId ||
    state.operation.livemode !== connection.livemode ||
    (state.operation.checkoutSessionId !== null &&
      state.operation.checkoutSessionId !== session.id) ||
    (state.operation.subscriptionId !== null &&
      state.operation.subscriptionId !== resourceId(session.subscription))
  )
    return yield* uncertainCheckout("Checkout does not match its captured operation.");
  if (state.customer.removalId !== null)
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
    );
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
  const evidence = yield* verifyCheckoutActivation({
    stripe: connection.stripe,
    session,
    operationId,
    planVersionId: state.operation.planVersionId,
    stripeCustomerId,
    productId,
    priceId,
    terms: { productId, amountMinor, currency, interval: billingInterval, taxTreatment },
    now,
    beforeInvoiceRead: (invoiceId) =>
      checkoutTransaction(options, (tx) =>
        readInvoiceRevision(tx, options.tables, invoiceId, connection),
      ),
  });
  if (!evidence) {
    return {
      kind: "pending" as const,
      result: yield* unfinishedPayment(connection.stripe, session),
    };
  }
  // @lat: [[stripeExecution#Completion and recovery]]
  // A recovered paid Checkout must close its original request before a dependent
  // source mutation can be admitted. This checkpoint is not target activation.
  if (state.sourceVersion?.amountMinor != null && request) {
    yield* checkpointSession(options, operationId, request, session);
    yield* checkoutTransaction(options, (tx) =>
      Effect.gen(function* () {
        const current = yield* readCheckoutPurchase(tx, options.tables, operationId);
        if (
          !current.request ||
          !sameCheckoutRequest(current.request, request) ||
          !current.request.senderRevision ||
          current.customer.removalId !== null ||
          current.operation.outcome !== "unresolved"
        )
          return yield* uncertainCheckout("Checkout sender progress changed before source work.");
        yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
          appliedSubscriptionItemId: evidence.appliedTerms.subscriptionItemId,
          currentPeriodStartAt: new Date(evidence.periodStartsAt),
          currentPeriodEndAt: new Date(evidence.periodEndsAt),
          ...clearPurchaseAction,
        });
      }),
    );
  }
  // @lat: [[provider#Cross-currency verification]]
  // Synza continues this retained cancellation without host reentry. Unknown
  // execution grants no target access and is not proof of eventual completion.
  const sourceCancellation =
    state.sourceVersion?.amountMinor != null
      ? yield* cancelCheckoutSource(options, operationId, connection, stripeCustomerId).pipe(
          Effect.catchIf(
            (error) => error.code === "OUTCOME_UNKNOWN",
            () => Effect.void,
          ),
        )
      : undefined;
  if (state.sourceVersion?.amountMinor != null && !sourceCancellation)
    return {
      kind: "pending" as const,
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
    if (current.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
    if (
      current.customer.removalId !== null ||
      current.operation.outcome !== "unresolved" ||
      (current.operation.checkoutSessionId !== null &&
        current.operation.checkoutSessionId !== session.id) ||
      (current.operation.subscriptionId !== null &&
        current.operation.subscriptionId !== resourceId(session.subscription)) ||
      (current.request && (!request || !sameCheckoutRequest(current.request, request))) ||
      (!current.request &&
        (current.operation.checkoutSessionId !== session.id ||
          current.operation.appliedSubscriptionItemId !==
            evidence.appliedTerms.subscriptionItemId)) ||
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
    const activationAt = yield* DateTime.nowAsDate;
    const completion = yield* completePurchase(tx, options.tables, operationId, {
      now: activationAt,
      occupancy: purchaseCompletionStore(options.tables),
      evidence: {
        kind: "paidService",
        customerRowId: current.customer.id,
        planVersionId: current.operation.planVersionId,
        sourceAssignmentId: current.operation.sourceAssignmentId,
        verifiedAt: new Date(evidence.verifiedAt),
        ...(sourceCancellation
          ? {
              sourceCancellation: {
                assignmentId: sourceCancellation.captured.source.id,
                endsAt: new Date(sourceCancellation.captured.fact.boundary * 1000),
                verifiedAt: sourceCancellation.verifiedAt,
              },
            }
          : {}),
        coverage: {
          startsAt: new Date(evidence.periodStartsAt),
          endsAt: new Date(evidence.periodEndsAt),
          verifiedAt: new Date(evidence.verifiedAt),
        },
      },
    });
    yield* writeInvoiceProjection(tx, options.tables, {
      customerRowId: current.customer.id,
      invoice: evidence.invoice,
      expectedRevision: evidence.invoiceRevision,
      scope: connection,
    });
    yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
      checkoutSessionId: session.id,
      subscriptionId: resourceId(session.subscription)!,
      ...retireAcceptedAction({ ...current.operation, outcome: "accepted" }),
      currentPeriodStartAt: new Date(evidence.periodStartsAt),
      currentPeriodEndAt: new Date(evidence.periodEndsAt),
      observationRevision: crypto.randomUUID(),
      appliedSubscriptionItemId: evidence.appliedTerms.subscriptionItemId,
      status: evidence.status,
      cancelAtPeriodEnd: evidence.cancelAtPeriodEnd,
      subscriptionScheduleId: evidence.subscriptionScheduleId,
    });
    if (sourceCancellation)
      yield* acceptAssignmentObservation(
        tx,
        options.tables,
        sourceCancellation.observation.identity,
        {
          cancelAtPeriodEnd: sourceCancellation.cancelAtPeriodEnd,
        },
      );
    return { changed: completion.changed, result: acceptedResult };
  });
  return { kind: "ready" as const, accept };
});

const cancelCheckoutSource = Effect.fnUntraced(function* (
  options: PurchaseExecutionConfig & { readonly tables: PaidPurchaseTables },
  operationId: string,
  connection: Effect.Success<ReturnType<typeof connectStripeCustomer>>,
  stripeCustomerId: string,
) {
  const captured = yield* checkoutTransaction(options, (tx) =>
    readPaidPurchase(tx, options.tables, operationId),
  );
  const observation = yield* checkoutTransaction(options, (tx) =>
    readAssignmentObservation(tx, options.tables, {
      customerId: captured.operation.customerId,
      assignmentId: captured.source.id,
      planVersionId: captured.source.planVersionId,
      subscriptionId: captured.operation.sourceSubscriptionId!,
    }),
  );
  if (
    captured.kind !== "crossCurrency" ||
    captured.stripeCustomerId !== stripeCustomerId ||
    captured.scope !== `${connection.accountId}:${connection.livemode}`
  ) {
    return yield* uncertainCheckout("The original cross-currency source is inconsistent.");
  }
  const context: PaidTransitionContext = {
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
  };
  const store = makePaidTransitionStore({
    ...options,
    operationId,
    accountId: connection.accountId,
    livemode: connection.livemode,
    // Cross-currency never clears conflicting future work.
    acceptClearance: () =>
      uncertainCheckout("Source future work conflicts with currency replacement."),
  });
  const facts = yield* continuePaidTransition(
    { ...options, stripe: connection.stripe, store },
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

const prepareCheckout = Effect.fnUntraced(function* (
  options: CheckoutOptions,
  operationId: string,
  stripeCustomerId: string,
  connection: Effect.Success<ReturnType<typeof connectStripeCustomer>>,
  invocation: Parameters<PurchaseIntegration<SynzaError>["continuePurchase"]>[1],
  defaultPaymentMethodId?: string,
) {
  return yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutPurchase(tx, options.tables, operationId);
      yield* Effect.try({
        try: () => assertOperationScope(state.operation, connection),
        catch: () => checkoutError("The original operation scope differs."),
      });
      if (state.action?.step === "createSubscription")
        return { direct: true as const, request: undefined, send: false };
      if (state.request) {
        const request = yield* readPurchaseRequest(
          tx,
          options.tables,
          state.operation,
          stripeCustomerId,
        );
        if (!request) return yield* uncertainCheckout("Checkout inputs are unavailable.");
        const parameters = yield* decodeCheckoutRequest(state, request);
        if (
          parameters.customer !== stripeCustomerId ||
          state.request.accountId !== connection.accountId ||
          state.request.livemode !== connection.livemode
        )
          return yield* uncertainCheckout("Checkout belongs to another Stripe destination.");
        return { request, send: false };
      }
      if (state.operation.checkoutSessionId && state.operation.appliedSubscriptionItemId)
        return { request: undefined, send: false };
      if (state.action || state.operation.checkoutSessionId || state.operation.subscriptionId)
        return yield* uncertainCheckout("The original Checkout action is unavailable.");
      if (state.customer.removalId !== null || state.operation.outcome !== "unresolved") {
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Checkout admission is closed." }),
        );
      }
      const mappings = yield* tx.all(
        options.tables.synza_stripe_product.where({ planVersionId: state.target.id }),
      );
      const mapping = mappings[0];
      if (
        mappings.length !== 1 ||
        !mapping?.mappingVerifiedAt ||
        !mapping.stripeProductId ||
        !mapping.stripePriceId ||
        mapping.publicationScope !== `${connection.accountId}:${connection.livemode}`
      )
        return yield* uncertainCheckout("The captured Plan has no matching Stripe mapping.");
      const now = yield* DateTime.nowAsDate;
      if (defaultPaymentMethodId && state.sourceVersion?.amountMinor != null)
        return yield* uncertainCheckout("Paid currency replacement requires Checkout.");
      const fields = {
        ...clearPurchaseAction,
        pendingFirstAttemptAt: now,
        pendingSenderRevision: null,
        pendingKind: defaultPaymentMethodId
          ? ("createSubscription" as const)
          : ("checkout" as const),
        pendingTargetId: defaultPaymentMethodId ?? null,
        pendingSuccessUrl: defaultPaymentMethodId ? null : invocation.successUrl,
        pendingCancelUrl: defaultPaymentMethodId ? null : invocation.cancelUrl,
      };
      const request = yield* readPurchaseRequest(
        tx,
        options.tables,
        {
          ...state.operation,
          ...fields,
        },
        stripeCustomerId,
      );
      if (!request) return yield* uncertainCheckout("Checkout inputs cannot be prepared.");
      yield* tx.update(options.tables.synza_stripe_subscription, state.operation.stripeId, fields);
      return { direct: !!defaultPaymentMethodId, request, send: true };
    }),
  );
});

const claimCheckoutRetry = Effect.fnUntraced(function* (
  options: CheckoutOptions,
  operationId: string,
  original: RequestStep,
  now: Date,
) {
  return yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutPurchase(tx, options.tables, operationId);
      const request = yield* readPurchaseRequest(tx, options.tables, state.operation);
      if (
        !request ||
        request.requestId !== original.requestId ||
        request.observedResourceId !== undefined ||
        !request.senderRevision ||
        request.senderRevision !== original.senderRevision ||
        state.customer.removalId !== null ||
        !isWithinStripeRetryWindow(request.firstAttemptAt, now.getTime())
      )
        return undefined;
      yield* decodeCheckoutRequest(state, request);
      if (!sameCheckoutRequest(request, original)) return undefined;
      const claimed = { ...request, senderRevision: null };
      yield* tx.update(options.tables.synza_stripe_subscription, state.operation.stripeId, {
        pendingSenderRevision: null,
      });
      return claimed;
    }),
  );
});

// @lat: [[stripe#Remote execution and local acceptance]]
const sendCheckout = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  request: RequestStep,
) {
  const state = yield* loadPurchase(options, operationId);
  yield* decodeCheckoutRequest(state, request);
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig, request);
  const sent = yield* Effect.result(
    Effect.tryPromise({
      // Pass the exact frozen JSON, not a reconstruction from today's options.
      try: () =>
        stripe.checkout.sessions.create(request.parameters, {
          ...stripeRequestOptions,
          idempotencyKey: request.requestId,
        }),
      catch: () => checkoutError("Checkout creation is unconfirmed."),
    }),
  );
  yield* finishCheckoutSender(options, operationId, request.requestId, crypto.randomUUID());
  const session = yield* Effect.fromResult(sent);
  if (!matchesSession(session, state, request)) {
    return yield* uncertainCheckout("Stripe returned an inconsistent Checkout.");
  }
  yield* checkpointSession(options, operationId, request, session);
  return session;
}, Effect.uninterruptible);

function matchesSession(
  session: Stripe.Checkout.Session,
  state: Effect.Success<ReturnType<typeof readCheckoutPurchase>>,
  request: PurchaseActionIdentity | undefined,
) {
  return Boolean(
    matchesSessionOwnership(session, state, request) &&
    session.metadata?.[productMetadataKey] === state.mapping.stripeProductId &&
    (!request ||
      (state.operation.pendingKind === "checkout" &&
        session.success_url === state.operation.pendingSuccessUrl &&
        session.cancel_url === state.operation.pendingCancelUrl)) &&
    session.currency === state.target.currency &&
    session.payment_method_types?.length === 1 &&
    session.payment_method_types[0] === "card",
  );
}

function matchesSessionOwnership(
  session: Stripe.Checkout.Session,
  state: Effect.Success<ReturnType<typeof readCheckoutOwnership>>,
  request: PurchaseActionIdentity | undefined,
) {
  return Boolean(
    session.id &&
    session.object === "checkout.session" &&
    session.mode === "subscription" &&
    session.livemode === state.operation.livemode &&
    resourceId(session.customer) === state.stripeCustomerId &&
    (request
      ? session.client_reference_id === state.operation.id &&
        session.metadata?.[operationMetadataKey] === state.operation.id &&
        session.metadata?.[versionMetadataKey] === state.operation.planVersionId &&
        session.metadata?.[requestMetadataKey] === request.requestId
      : state.operation.checkoutSessionId === session.id) &&
    (state.operation.checkoutSessionId === null ||
      state.operation.checkoutSessionId === session.id) &&
    (state.operation.subscriptionId === null ||
      state.operation.subscriptionId === resourceId(session.subscription)),
  );
}

const checkpointSession = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  request: PurchaseActionIdentity,
  session: Stripe.Checkout.Session,
) {
  yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutOwnership(tx, options.tables, operationId);
      const current = state.request;
      if (state.operation.outcome === "accepted") {
        if (
          state.operation.checkoutSessionId !== session.id ||
          state.operation.subscriptionId !== resourceId(session.subscription) ||
          (current && current.requestId !== request.requestId)
        )
          return yield* uncertainCheckout("The accepted Checkout result differs.");
        return;
      }
      if (
        !current ||
        !sameCheckoutRequest(current, request) ||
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
        state.operation.subscriptionId !== subscriptionId
      ) {
        return yield* uncertainCheckout("The original provider Subscription is inconsistent.");
      }
      yield* tx.update(options.tables.synza_stripe_subscription, state.operation.stripeId, {
        checkoutSessionId: session.id,
        subscriptionId,
      });
    }),
  );
});

const recoverCheckout = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  request: PurchaseActionIdentity,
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
  original: PurchaseActionIdentity,
  session: Stripe.Checkout.Session,
) {
  yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutPurchase(tx, options.tables, operationId);
      if (
        state.operation.outcome !== "unresolved" ||
        state.operation.checkoutSessionId !== session.id ||
        !state.request ||
        !sameCheckoutRequest(state.request, original) ||
        !matchesSession(session, state, state.request) ||
        session.status !== "expired" ||
        session.subscription !== null ||
        session.payment_status !== "unpaid" ||
        !state.request.senderRevision
      )
        return yield* uncertainCheckout("Unpaid Checkout closure is unconfirmed.");
      const now = yield* DateTime.nowAsDate;
      yield* completePurchase(tx, options.tables, operationId, {
        now,
        occupancy: purchaseCompletionStore(options.tables),
        evidence: {
          kind: "closed",
          customerRowId: state.customer.id,
          planVersionId: state.operation.planVersionId,
          sourceAssignmentId: state.operation.sourceAssignmentId,
          verifiedAt: now,
          reason: "EXPIRED_UNPAID_CHECKOUT",
        },
      });
      yield* tx.update(options.tables.synza_stripe_subscription, state.operation.stripeId, {
        ...clearPurchaseAction,
        clearancePhase: null,
      });
    }),
  );
});

const unfinishedPayment = Effect.fnUntraced(function* (
  stripe: Stripe,
  session: Stripe.Checkout.Session,
) {
  const stripeCustomerId = resourceId(session.customer);
  const subscriptionId = resourceId(session.subscription);
  if (!stripeCustomerId || !subscriptionId)
    return yield* uncertainCheckout("The invoice continuation ownership is unavailable.");
  return yield* invoiceContinuation(stripe, resourceId(session.invoice), {
    stripeCustomerId,
    subscriptionId,
    livemode: session.livemode,
  });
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
  const association = yield* readAssociation(tx, options.tables, state.customer.id).pipe(
    Effect.mapError((error) => (error instanceof CustomerError ? new SynzaError(error) : error)),
  );
  if (
    state.operation.planVersionId !== input.planVersionId ||
    association?.stripeCustomerId !== input.stripeCustomerId ||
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
  if (state.request) {
    if (
      state.request.requestId !== input.metadataRequestId ||
      state.request.accountId !== input.accountId ||
      state.request.livemode !== input.livemode
    )
      return yield* Effect.fail(unknownNotification());
  } else if (
    state.operation.outcome !== "accepted" &&
    (state.operation.checkoutSessionId !== input.checkoutSessionId ||
      state.operation.subscriptionId !== input.subscriptionId ||
      !state.operation.appliedSubscriptionItemId)
  )
    return yield* Effect.fail(unknownNotification());
  else if (
    state.operation.accountId !== input.accountId ||
    state.operation.livemode !== input.livemode
  )
    return yield* Effect.fail(unknownNotification());
  return state;
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Continue the original paid start. Receipt completion shares its local acceptance.
export const consumeCheckoutCompleted = Effect.fnUntraced(function* (
  options: CheckoutNotificationOptions,
  claim: { readonly eventRowId: string; readonly claimId: string },
): Effect.fn.Return<{ readonly changed: boolean }, WebhookProcessingFailure> {
  const initial = yield* checkoutTransaction(options, (tx) =>
    readWebhookClaim(tx, options.tables, claim),
  );
  if (initial.status === "processed") return { changed: false };
  const input = initial.processingInput;
  if (input.kind !== "checkoutCompleted")
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "The Checkout claim is unavailable.",
      }),
    );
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
    | ((
        tx: JazzTransaction,
      ) => Effect.Effect<
        { readonly changed: boolean } | void,
        SynzaError | CustomerError | PurchaseError | JazzError
      >)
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
      binding.operation.id,
      binding.request,
      session,
      connection,
    );
    if (prepared.kind !== "ready") return yield* Effect.fail(unknownNotification());
    accept = prepared.accept;
  }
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
      const current = yield* readNotificationBinding(tx, options, input);
      if (
        current.customer.id !== binding.customer.id ||
        current.customer.removalId !== removalId ||
        (current.operation.outcome !== "accepted" &&
          current.request &&
          (!binding.request || !sameCheckoutRequest(current.request, binding.request))) ||
        (binding.operation.checkoutSessionId !== null &&
          current.operation.checkoutSessionId !== binding.operation.checkoutSessionId)
      )
        return yield* Effect.fail(unknownNotification());
      const result = accept
        ? yield* accept(tx).pipe(
            Effect.mapError((error) =>
              error instanceof CustomerError || error instanceof PurchaseError
                ? new SynzaError(error)
                : error,
            ),
          )
        : undefined;
      yield* markWebhookProcessed(tx, options.tables, claim.eventRowId);
      return { changed: result?.changed ?? false };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
  if (accepted.changed)
    yield* notifySubscriptionChange(
      { ...options, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
      binding.customer.customerId,
    );
  return accepted;
});
