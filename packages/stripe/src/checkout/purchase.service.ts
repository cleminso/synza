import { DateTime, Effect, Predicate } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingOperationError, SynzaError } from "synza/error";
import {
  activatePaidAssignment,
  resolveDestinations,
  type PurchaseIntegration,
  type SubscribeResult,
} from "synza/subscription";

import {
  connectStripeCustomer,
  customerPages,
  readAssociation,
} from "#customer/customer.storage.ts";
import { synchronizeCustomer } from "#customer/syncStripeCustomer.command.ts";
import { pendingActionChanges } from "#internal/pendingAction.ts";
import { makeStripeClient } from "#internal/stripeClient.ts";
import { isWithinStripeRetryWindow, stripeRequestOptions } from "#internal/stripeRequest.ts";
import { resourceId } from "#internal/stripeResource.ts";
import { readInvoiceRevision } from "#invoice/projection.storage.ts";
import {
  retireAcceptedAction,
  prepareOperationScope,
} from "#subscription/acceptedRequestEvidence.ts";
import { recordVerifiedInvoice } from "#subscription/invoiceEvidence.storage.ts";
import {
  acceptAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
} from "#subscription/observation.storage.ts";
import { preparePaidPurchase, readPaidPurchase } from "#subscription/paidPurchase.storage.ts";
import {
  continuePaidTransition,
  type PaidTransitionContext,
} from "#subscription/paidTransition.provider.ts";
import { makePaidTransitionStore } from "#subscription/paidTransition.storage.ts";
import { readPurchaseRequest, resolveCapturedSelection } from "#subscription/purchase.storage.ts";
import {
  clearPurchaseAction,
  type PurchaseRequest as RequestStep,
} from "#subscription/purchaseAction.model.ts";
import type {
  PurchaseExecutionConfig,
  PaidPurchaseExecutionTables as PaidPurchaseTables,
} from "#subscription/purchaseExecution.model.ts";

import { verifyCheckoutActivation } from "./evidence.provider.ts";
import {
  finishCheckoutSender,
  checkoutError,
  checkoutPageUrl,
  checkoutTransaction,
  isUnsentCheckout,
  decodeCheckoutRequest,
  decodeCheckoutOwnershipRequest,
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
} from "./purchase.storage.ts";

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
    catch: billingOperationError,
  });
  if (initial.sourceVersion?.amountMinor != null) {
    const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
    yield* preparePaidPurchase(options, stripe, operationId);
  }
  if (initial.customer.removalId !== null && !initial.request) {
    yield* checkoutTransaction(options, (tx) =>
      acceptUnsentCheckoutRemoval(tx, options.tables, operationId),
    );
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
      Effect.mapError(billingOperationError),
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
    Effect.mapError(billingOperationError),
  );
  const admission = yield* prepareCheckout(
    options,
    operationId,
    stripeCustomerId,
    connection,
    invocation,
  );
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
        catch: billingOperationError,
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
  request: RequestStep | undefined,
  session: Stripe.Checkout.Session,
  connection: Effect.Success<ReturnType<typeof connectStripeCustomer>>,
) {
  const state = yield* loadPurchase(options, operationId);
  const parameters = request ? yield* decodeCheckoutRequest(state, request) : undefined;
  const stripeCustomerId = parameters?.customer ?? state.stripeCustomerId;
  if (!stripeCustomerId) return yield* uncertainCheckout("The Checkout Customer is unavailable.");
  if (
    (request && (!state.request || !sameCheckoutRequest(state.request, request))) ||
    (!request &&
      (!state.operation.checkoutSessionId ||
        !state.operation.appliedPriceId ||
        !state.operation.appliedSubscriptionItemId)) ||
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
  const priceId = parameters?.line_items[0]?.price ?? state.operation.appliedPriceId;
  let productId = parameters?.metadata[productMetadataKey];
  if (!productId && priceId) {
    const price = yield* stripeRead(() =>
      connection.stripe.prices.retrieve(priceId, {}, stripeRequestOptions),
    );
    productId = resourceId(price.product);
  }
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
  if (!evidence)
    return {
      kind: "pending" as const,
      result: yield* unfinishedPayment(connection.stripe, session),
    };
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
          !current.request.senderFinishedAt ||
          current.customer.removalId !== null ||
          current.operation.outcome !== "unresolved"
        )
          return yield* uncertainCheckout("Checkout sender progress changed before source work.");
        yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
          appliedSubscriptionItemId: evidence.appliedTerms.subscriptionItemId,
          appliedPriceId: evidence.appliedTerms.priceId,
          currentPeriodStartAt: new Date(evidence.periodStartsAt),
          currentPeriodEndAt: new Date(evidence.periodEndsAt),
          ...clearPurchaseAction,
          updatedAt: yield* DateTime.nowAsDate,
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
          current.operation.appliedPriceId !== priceId)) ||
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
    const selection = yield* resolveCapturedSelection(
      tx,
      options.tables,
      current.customer,
      current.operation,
    );
    if (
      selection.samePlan ||
      (selection.sourceVersion?.amountMinor != null && !sourceCancellation)
    ) {
      return yield* uncertainCheckout("The captured paid activation is no longer eligible.");
    }
    if (sourceCancellation) {
      yield* checkAssignmentObservation(tx, options.tables, sourceCancellation.observation);
      const paid = yield* readPaidPurchase(tx, options.tables, operationId);
      const original = sourceCancellation.captured;
      if (
        current.operation.sourceCancellationRequestId === null ||
        (sourceCancellation.request &&
          current.operation.sourceCancellationRequestId !== sourceCancellation.request.requestId) ||
        current.operation.pendingRequestId !== null ||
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
    const assignmentId = yield* activatePaidAssignment(tx, options.tables, {
      customerRowId: current.customer.id,
      planVersionId: current.operation.planVersionId,
      sourceAssignmentId: current.operation.sourceAssignmentId,
      now: activationAt,
      ...(sourceCancellation
        ? {
            verifiedSourceCancellation: {
              assignmentId: sourceCancellation.captured.source.id,
              endsAt: new Date(sourceCancellation.captured.fact.boundary * 1000),
              verifiedAt: sourceCancellation.verifiedAt,
            },
          }
        : {}),
      verifiedCoverage: {
        startsAt: new Date(evidence.periodStartsAt),
        endsAt: new Date(evidence.periodEndsAt),
        verifiedAt: new Date(evidence.verifiedAt),
      },
    });
    yield* recordVerifiedInvoice(tx, options.tables, {
      customerRowId: current.customer.id,
      now: activationAt,
      invoice: evidence.invoice,
      expectedRevision: evidence.invoiceRevision,
      scope: connection,
    });
    yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
      checkoutSessionId: session.id,
      subscriptionId: resourceId(session.subscription)!,
      ...retireAcceptedAction({ ...current.operation, outcome: "accepted" }),
      outcome: "accepted",
      resultAssignmentId: assignmentId,
      outcomeRecordedAt: activationAt,
      updatedAt: activationAt,
      currentPeriodStartAt: new Date(evidence.periodStartsAt),
      currentPeriodEndAt: new Date(evidence.periodEndsAt),
      syncedAt: new Date(evidence.verifiedAt),
      appliedSubscriptionItemId: evidence.appliedTerms.subscriptionItemId,
      appliedPriceId: evidence.appliedTerms.priceId,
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
          syncedAt: sourceCancellation.verifiedAt,
          updatedAt: activationAt,
        },
      );
    return { changed: true, result: acceptedResult };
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
    (captured.source.phase === "ended" &&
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
) {
  return yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutPurchase(tx, options.tables, operationId);
      const scope = yield* Effect.try({
        try: () => prepareOperationScope(state.operation, connection),
        catch: () => checkoutError("The original operation scope differs."),
      });
      if (state.request) {
        const parameters = yield* decodeCheckoutRequest(state, state.request);
        if (
          parameters.customer !== stripeCustomerId ||
          state.request.accountId !== connection.accountId ||
          state.request.livemode !== connection.livemode
        )
          return yield* uncertainCheckout("Checkout belongs to another Stripe destination.");
        return { request: state.request, send: false };
      }
      if (
        state.operation.checkoutSessionId &&
        state.operation.appliedPriceId &&
        state.operation.appliedSubscriptionItemId
      )
        return { request: undefined, send: false };
      if (state.action || state.operation.checkoutSessionId)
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
      const requestId = crypto.randomUUID();
      const fields = {
        ...clearPurchaseAction,
        ...scope,
        ...pendingActionChanges({
          requestId,
          outcome: "unresolved",
          apiVersion: stripeRequestOptions.apiVersion,
          recipeVersion: 1,
          firstAttemptAt: now,
          senderFinishedAt: null,
        }),
        pendingActionKind: "checkout" as const,
        pendingPriceId: mapping.stripePriceId,
        pendingProductId: mapping.stripeProductId,
        pendingSuccessUrl: invocation.successUrl,
        pendingCancelUrl: invocation.cancelUrl,
        updatedAt: now,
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
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, fields);
      return { request, send: true };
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
      const request = state.request;
      if (
        !request ||
        request.requestId !== original.requestId ||
        request.outcome !== "unresolved" ||
        !request.senderFinishedAt ||
        state.customer.removalId !== null ||
        !isWithinStripeRetryWindow(request.firstAttemptAt, now.getTime())
      )
        return undefined;
      yield* decodeCheckoutRequest(state, request);
      if (!sameCheckoutRequest(request, original)) return undefined;
      const claimed = { ...request, senderFinishedAt: undefined };
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
        pendingSenderFinishedAt: null,
        updatedAt: now,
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
  return yield* Effect.uninterruptibleMask(() =>
    Effect.gen(function* () {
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
      const finishedAt = yield* DateTime.nowAsDate;
      yield* finishCheckoutSender(options, operationId, request.requestId, finishedAt);
      const session = yield* Effect.fromResult(sent);
      if (!matchesSession(session, state, request)) {
        return yield* uncertainCheckout("Stripe returned an inconsistent Checkout.");
      }
      yield* checkpointSession(options, operationId, request, session);
      return session;
    }),
  );
});

function matchesSession(
  session: Stripe.Checkout.Session,
  state: Effect.Success<ReturnType<typeof readCheckoutPurchase>>,
  request: RequestStep | undefined,
) {
  const parameters = request?.parameters;
  return Boolean(
    matchesSessionOwnership(session, state, request) &&
    (!parameters ||
      (session.metadata?.[productMetadataKey] ===
        (Predicate.isObjectOrArray(parameters.metadata) && productMetadataKey in parameters.metadata
          ? parameters.metadata[productMetadataKey]
          : undefined) &&
        session.success_url === parameters.success_url &&
        session.cancel_url === parameters.cancel_url)) &&
    session.currency === state.target.currency &&
    session.payment_method_types?.length === 1 &&
    session.payment_method_types[0] === "card",
  );
}

function matchesSessionOwnership(
  session: Stripe.Checkout.Session,
  state: Effect.Success<ReturnType<typeof readCheckoutOwnership>>,
  request: RequestStep | undefined,
) {
  const parameters = request?.parameters;
  return Boolean(
    session.id &&
    session.object === "checkout.session" &&
    session.mode === "subscription" &&
    session.livemode === state.operation.livemode &&
    resourceId(session.customer) === (parameters?.customer ?? state.stripeCustomerId) &&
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
  request: RequestStep,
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
      if (current) yield* decodeCheckoutOwnershipRequest(state, current);
      if (
        !current ||
        !sameCheckoutRequest(current, request) ||
        current.outcome === "confirmedFailure" ||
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
      const now = yield* DateTime.nowAsDate;
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
        checkoutSessionId: session.id,
        subscriptionId,
        pendingOutcome: "verifiedResult",
        updatedAt: now,
      });
    }),
  );
});

const recoverCheckout = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  request: RequestStep,
  stripe: Stripe,
) {
  const state = yield* checkoutTransaction(options, (tx) =>
    readCheckoutOwnership(tx, options.tables, operationId),
  );
  const purchase =
    state.customer.removalId === null ? yield* loadPurchase(options, operationId) : undefined;
  const parameters = purchase
    ? yield* decodeCheckoutRequest(purchase, request)
    : yield* decodeCheckoutOwnershipRequest(state, request);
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
            customer: parameters.customer,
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

// @lat: [[stripeExecution#Customer removal coordination]]
// Never-sent closure is a business outcome, not a remote checkpoint. Its caller
// supplies the transaction so all removal outcomes can join receipt completion.
export const acceptUnsentCheckoutRemoval = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CheckoutRecoveryOptions["tables"],
  operationId: string,
) {
  const state = yield* readCheckoutOwnership(tx, tables, operationId);
  if (state.customer.removalId === null || !isUnsentCheckout(state.operation))
    return yield* uncertainCheckout("Checkout removal requires reconciliation.");
  const now = yield* DateTime.nowAsDate;
  yield* tx.update(tables.synza_stripe_subscription, operationId, {
    outcome: "terminalUnpaid",
    outcomeReason: "REMOVAL_BEFORE_CHECKOUT",
    outcomeRecordedAt: now,
    updatedAt: now,
  });
});

const closeUnpaidCheckout = Effect.fnUntraced(function* (
  options: CheckoutOptions,
  operationId: string,
  original: RequestStep,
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
        !state.request.senderFinishedAt
      )
        return yield* uncertainCheckout("Unpaid Checkout closure is unconfirmed.");
      const now = yield* DateTime.nowAsDate;
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
        outcome: "terminalUnpaid",
        outcomeReason: "EXPIRED_UNPAID_CHECKOUT",
        ...clearPurchaseAction,
        outcomeRecordedAt: now,
        updatedAt: now,
      });
    }),
  );
});

const unfinishedPayment = Effect.fnUntraced(function* (
  stripe: Stripe,
  session: Stripe.Checkout.Session,
) {
  const invoiceId = resourceId(session.invoice);
  if (invoiceId) {
    const invoice = yield* stripeRead(() =>
      stripe.invoices.retrieve(invoiceId, {}, stripeRequestOptions),
    );
    if (invoice.status === "open" && invoice.amount_remaining > 0) {
      const hostedUrl = checkoutPageUrl(invoice.hosted_invoice_url);
      if (!hostedUrl || !Number.isSafeInteger(invoice.total)) {
        return yield* uncertainCheckout("The invoice has no usable payment continuation.");
      }
      return {
        changed: false,
        result: {
          status: "interaction_required",
          paymentUrl: null,
          requiredAction: null,
          invoice: {
            currency: invoice.currency,
            hostedUrl,
            providerInvoiceId: invoice.id,
            status: invoice.status,
            totalAmount: invoice.total,
          },
        } satisfies SubscribeResult,
      };
    }
  }
  return {
    changed: false,
    result: { status: "pending", paymentUrl: null, requiredAction: null } satisfies SubscribeResult,
  };
});

// @lat: [[stripeExecution#Customer removal coordination]]
// Removal may discover a prepared Checkout but must never create one or activate access.
export const reconcileCheckoutForRemoval = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
) {
  const state = yield* checkoutTransaction(options, (tx) =>
    readCheckoutOwnership(tx, options.tables, operationId),
  );
  if (state.customer.removalId === null) return;
  if (!state.request) return;
  const connection = yield* connectStripeCustomer(options).pipe(
    Effect.mapError(billingOperationError),
  );
  if (
    state.request.accountId !== connection.accountId ||
    state.request.livemode !== connection.livemode
  )
    return yield* uncertainCheckout("Checkout cleanup belongs to another Stripe destination.");
  const session = yield* recoverCheckout(options, operationId, state.request, connection.stripe);
  if (!session) {
    return yield* uncertainCheckout("Checkout cleanup awaits original sender reconciliation.");
  }
});
