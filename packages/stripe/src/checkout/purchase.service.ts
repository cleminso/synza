import { DateTime, Effect, Predicate } from "effect";
import {
  acceptAssignmentObservation,
  checkAssignmentObservation,
  readAssignmentObservation,
} from "../subscription/observation.storage.ts";
import type Stripe from "stripe";
import type { JazzTransaction } from "jazz-tools/effect";
import { activatePaidAssignment, SynzaError, type SubscribeResult } from "synza/effect";
import {
  connectStripeCustomer,
  customerPages,
  readAssociation,
} from "../customer/customer.storage.ts";
import { synchronizeCustomer } from "../customer/syncStripeCustomer.command.ts";
import { makeStripeClient } from "../internal/stripeClient.ts";
import type { RequestStep } from "../jazz/stripe.payloads.ts";
import { isWithinStripeRetryWindow, stripeRequestOptions } from "../internal/stripeRequest.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";
import { resolveCapturedSelection } from "../subscription/purchase.storage.ts";
import { verifyCheckoutActivation } from "./evidence.provider.ts";
import { recordVerifiedInvoice } from "../subscription/invoiceEvidence.storage.ts";
import { readInvoiceRevision } from "../invoice/projection.storage.ts";
import { readPaidPurchase } from "../subscription/paidPurchase.storage.ts";
import type {
  PurchaseExecutionConfig,
  PaidPurchaseExecutionTables as PaidPurchaseTables,
} from "../subscription/purchaseExecution.model.ts";
import {
  continuePaidTransition,
  type PaidTransitionContext,
} from "../subscription/paidTransition.provider.ts";
import {
  makePaidTransitionStore,
  paidTransitionStep,
  sameOriginalPaidRequest,
} from "../subscription/paidTransition.storage.ts";
import {
  changeCheckoutRequest,
  checkoutError,
  checkoutPageUrl,
  checkoutRoute,
  checkoutTransaction,
  isUnsentCheckout,
  decodeCheckoutRequest,
  operationMetadataKey,
  productMetadataKey,
  readCheckoutPurchase,
  requestMetadataKey,
  sameCheckoutRequest,
  uncertainCheckout,
  versionMetadataKey,
  type CheckoutOptions,
  type CheckoutRecoveryOptions,
} from "./purchase.storage.ts";
import { resourceId } from "../internal/stripeResource.ts";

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
) {
  const initial = yield* loadPurchase(options, operationId);
  if (initial.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
  if (initial.operation.outcome !== "unresolved") {
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The purchase is already closed." }),
    );
  }
  if (initial.sourceVersion?.amountMinor != null) {
    yield* checkoutTransaction(options, (tx) => readPaidPurchase(tx, options.tables, operationId));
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
  if (!stripeCustomerId || association?.removalCleanup) {
    return yield* uncertainCheckout("The Stripe Customer association is unavailable.");
  }
  const connection = yield* connectStripeCustomer(options).pipe(
    Effect.mapError(billingOperationError),
  );
  const admission = yield* prepareCheckout(options, operationId, stripeCustomerId, connection);
  let session: Stripe.Checkout.Session | undefined;
  if (admission.send) {
    session = yield* sendCheckout(options, operationId, admission.request);
  } else {
    session = yield* recoverCheckout(options, operationId, admission.request, connection.stripe);
    if (!session) {
      const now = yield* DateTime.nowAsDate;
      const retry = yield* claimCheckoutRetry(options, operationId, admission.request, now);
      if (retry) session = yield* sendCheckout(options, operationId, retry);
    }
  }
  if (!session) {
    return yield* uncertainCheckout(
      "Checkout execution needs reconciliation under the original key.",
    );
  }
  const state = yield* loadPurchase(options, operationId);
  if (state.operation.outcome === "accepted") return { changed: false, result: acceptedResult };
  const parameters = yield* decodeCheckoutRequest(state, admission.request);
  if (
    !matchesSession(session, state, admission.request) ||
    parameters.customer !== stripeCustomerId ||
    admission.request.accountId !== connection.accountId ||
    admission.request.livemode !== connection.livemode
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
    yield* closeUnpaidCheckout(options, operationId, session.id);
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The original Checkout expired unpaid." }),
    );
  }
  if (session.status === "open") {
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
  request: RequestStep,
  session: Stripe.Checkout.Session,
  connection: Effect.Success<ReturnType<typeof connectStripeCustomer>>,
) {
  const state = yield* loadPurchase(options, operationId);
  const parameters = yield* decodeCheckoutRequest(state, request);
  const stripeCustomerId = parameters.customer;
  if (
    !state.request ||
    !sameCheckoutRequest(state.request, request) ||
    !matchesSession(session, state, request) ||
    session.status !== "complete" ||
    request.accountId !== connection.accountId ||
    request.livemode !== connection.livemode ||
    (state.operation.checkoutSessionId !== null &&
      state.operation.checkoutSessionId !== session.id) ||
    (state.operation.subscriptionId !== null &&
      state.operation.subscriptionId !== resourceId(session.subscription)) ||
    (request.observedResourceId !== undefined && request.observedResourceId !== session.id)
  )
    return yield* uncertainCheckout("Checkout does not match its captured operation.");
  if (state.customer.removalId !== null)
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Customer removal is in progress." }),
    );
  const { amountMinor, currency, billingInterval, taxTreatment } = state.target;
  const productId = parameters.metadata[productMetadataKey];
  const priceId = parameters.line_items[0]?.price;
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
      checkoutTransaction(options, (tx) => readInvoiceRevision(tx, options.tables, invoiceId)),
    authorizedDiscountIds:
      parameters.discounts?.flatMap((discount) =>
        [discount.coupon, discount.promotion_code].filter((id): id is string => id !== undefined),
      ) ?? [],
  });
  if (!evidence)
    return {
      kind: "pending" as const,
      result: yield* unfinishedPayment(connection.stripe, session),
    };
  // @lat: [[stripeExecution#Completion and recovery]]
  // A recovered paid Checkout must close its original request before a dependent
  // source mutation can be admitted. This checkpoint is not target activation.
  if (state.sourceVersion?.amountMinor != null)
    yield* checkpointSession(options, operationId, request, session);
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
      !current.request ||
      !sameCheckoutRequest(current.request, request) ||
      !matchesSession(session, current, current.request) ||
      current.operation.sourceAssignmentId !== state.operation.sourceAssignmentId ||
      current.target.amountMinor !== state.target.amountMinor ||
      current.target.currency !== state.target.currency ||
      current.target.billingInterval !== state.target.billingInterval ||
      current.target.taxTreatment !== state.target.taxTreatment ||
      (current.request.observedResourceId !== undefined &&
        current.request.observedResourceId !== session.id)
    )
      return yield* Effect.fail(
        new SynzaError({ code: "CONFLICT", message: "Purchase eligibility changed." }),
      );
    const selection = yield* resolveCapturedSelection(
      tx,
      options.tables,
      current.customer,
      current.operation,
      current.capturedIntent,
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
      const cancellations = current.requests.filter(
        (step) => paidTransitionStep(step) === "cancelAtPeriodEnd",
      );
      if (
        cancellations.length !== 1 ||
        !cancellations[0] ||
        !sameOriginalPaidRequest(cancellations[0], sourceCancellation.request) ||
        cancellations[0].outcome !== "verifiedResult" ||
        cancellations[0].observedResourceId !== original.operation.sourceSubscriptionId ||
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
      operationId,
      assignmentId,
      now: activationAt,
      invoice: evidence.invoice,
      expectedRevision: evidence.invoiceRevision,
    });
    yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
      checkoutSessionId: session.id,
      subscriptionId: resourceId(session.subscription)!,
      retainedRequests: current.requests.map((step) =>
        step.requestId === request.requestId
          ? {
              ...step,
              outcome: "verifiedResult",
              observedResourceId: session.id,
              outcomeObservedAt: activationAt.toISOString(),
            }
          : step,
      ),
      outcome: "accepted",
      resultAssignmentId: assignmentId,
      outcomeRecordedAt: activationAt,
      updatedAt: activationAt,
      itemPeriods: [
        {
          subscriptionItemId: evidence.subscriptionItemId,
          periodStartAt: evidence.periodStartsAt,
          periodEndAt: evidence.periodEndsAt,
        },
      ],
      syncedAt: new Date(evidence.verifiedAt),
      appliedTerms: evidence.appliedTerms,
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
) {
  return yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutPurchase(tx, options.tables, operationId);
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
      const metadata = {
        [operationMetadataKey]: operationId,
        [versionMetadataKey]: state.target.id,
        [requestMetadataKey]: requestId,
        [productMetadataKey]: mapping.stripeProductId,
      };
      const request = {
        requestId,
        outcome: "unresolved",
        accountId: connection.accountId,
        livemode: connection.livemode,
        method: "POST",
        route: checkoutRoute,
        apiVersion: stripeRequestOptions.apiVersion,
        idempotencyKey: requestId,
        firstAttemptAt: now.toISOString(),
        parameters: {
          mode: "subscription",
          customer: stripeCustomerId,
          currency: state.target.currency,
          allowed_payment_method_types: ["card"],
          adaptive_pricing: { enabled: false },
          allow_promotion_codes: false,
          client_reference_id: operationId,
          line_items: [{ price: mapping.stripePriceId, quantity: 1 }],
          success_url: state.capturedIntent.successUrl,
          cancel_url: state.capturedIntent.cancelUrl,
          metadata,
          subscription_data: { metadata },
        },
      } satisfies RequestStep;
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
        retainedRequests: [...state.requests, request],
        updatedAt: now,
      });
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
      const claimed = { ...request };
      delete claimed.senderFinishedAt;
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
        retainedRequests: state.requests.map((step) =>
          step.requestId === claimed.requestId ? claimed : step,
        ),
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
              idempotencyKey: request.idempotencyKey,
            }),
          catch: () => checkoutError("Checkout creation is unconfirmed."),
        }),
      );
      const finishedAt = (yield* DateTime.nowAsDate).toISOString();
      yield* changeCheckoutRequest(options, operationId, request.requestId, {
        senderFinishedAt: finishedAt,
      });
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
  request: RequestStep,
) {
  const parameters = request.parameters;
  return Boolean(
    parameters &&
    session.id &&
    session.object === "checkout.session" &&
    session.mode === "subscription" &&
    session.livemode === request.livemode &&
    resourceId(session.customer) === parameters.customer &&
    session.client_reference_id === state.operation.id &&
    session.metadata?.[operationMetadataKey] === state.operation.id &&
    session.metadata?.[versionMetadataKey] === state.operation.planVersionId &&
    session.metadata?.[requestMetadataKey] === request.requestId &&
    session.metadata?.[productMetadataKey] ===
      (Predicate.isObjectOrArray(parameters.metadata) && productMetadataKey in parameters.metadata
        ? parameters.metadata[productMetadataKey]
        : undefined) &&
    session.success_url === state.capturedIntent.successUrl &&
    session.cancel_url === state.capturedIntent.cancelUrl &&
    session.currency === state.target.currency &&
    session.payment_method_types?.length === 1 &&
    session.payment_method_types[0] === "card",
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
      const state = yield* readCheckoutPurchase(tx, options.tables, operationId);
      const current = state.request;
      if (
        !current ||
        !sameCheckoutRequest(current, request) ||
        current.outcome === "confirmedFailure" ||
        !matchesSession(session, state, current)
      ) {
        return yield* uncertainCheckout("Checkout completion does not match its original request.");
      }
      if (
        state.operation.checkoutSessionId !== null &&
        state.operation.checkoutSessionId !== session.id
      ) {
        return yield* uncertainCheckout("The purchase has multiple Checkout results.");
      }
      if (current.observedResourceId !== undefined && current.observedResourceId !== session.id) {
        return yield* uncertainCheckout("The original Checkout result is inconsistent.");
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
        retainedRequests: state.requests.map((step) =>
          step.requestId === current.requestId
            ? {
                ...step,
                outcome: "verifiedResult",
                observedResourceId: session.id,
                outcomeObservedAt: now.toISOString(),
              }
            : step,
        ),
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
  const state = yield* loadPurchase(options, operationId);
  const parameters = yield* decodeCheckoutRequest(state, request);
  const sessionId = state.operation.checkoutSessionId ?? request.observedResourceId;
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
    if (!matchesSession(session, state, request))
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
  const state = yield* readCheckoutPurchase(tx, tables, operationId);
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
  sessionId: string,
) {
  yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutPurchase(tx, options.tables, operationId);
      if (
        state.operation.outcome !== "unresolved" ||
        state.operation.checkoutSessionId !== sessionId ||
        state.requests.some(
          (request) => request.outcome === "unresolved" || !request.senderFinishedAt,
        )
      )
        return yield* uncertainCheckout("Unpaid Checkout closure is unconfirmed.");
      const now = yield* DateTime.nowAsDate;
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
        outcome: "terminalUnpaid",
        outcomeReason: "EXPIRED_UNPAID_CHECKOUT",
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
  const state = yield* loadPurchase(options, operationId);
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
  if (!session || !state.request.senderFinishedAt) {
    return yield* uncertainCheckout("Checkout cleanup awaits original sender reconciliation.");
  }
});
