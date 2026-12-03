import { DateTime, Effect, Equal } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { billingOperationError, SynzaError } from "synza/error";
import {
  activatePaidAssignment,
  recordPurchaseOutcome,
  type SubscribeResult,
} from "synza/subscription";

import {
  checkoutTransaction,
  finishCheckoutSender,
  readCheckoutOwnership,
  readCheckoutPurchase,
  operationMetadataKey,
  versionMetadataKey,
  requestMetadataKey,
  productMetadataKey,
  sameCheckoutRequest,
  type CheckoutRecoveryOptions,
} from "#checkout/purchase.storage.ts";
import { connectStripeCustomer } from "#customer/customer.storage.ts";
import { makeStripeClient } from "#internal/stripeClient.ts";
import { isWithinStripeRetryWindow, stripeRequestOptions } from "#internal/stripeRequest.ts";
import { completeListEffect, resourceId } from "#internal/stripeResource.ts";
import { invoiceContinuation } from "#invoice/continuation.provider.ts";
import { readInvoiceRevision, writeInvoiceProjection } from "#invoice/projection.storage.ts";

import { verifySubscriptionEvidence } from "./evidence.provider.ts";
import {
  readPurchaseRequest,
  samePurchaseRequest,
  type PurchaseRequest,
} from "./paidTransition.storage.ts";
import {
  clearPurchaseAction,
  purchaseActionRequestId,
  resolveCapturedSelection,
  retireAcceptedAction,
  type PurchaseActionIdentity,
} from "./purchase.storage.ts";
import type {
  PaidPurchaseExecutionTables,
  PurchaseExecutionConfig,
} from "./purchaseExecution.model.ts";

type Options = PurchaseExecutionConfig & { readonly tables: PaidPurchaseExecutionTables };
type Connection = Effect.Success<ReturnType<typeof connectStripeCustomer>>;
const acceptedResult = {
  status: "accepted",
  paymentUrl: null,
  requiredAction: null,
} satisfies SubscribeResult;
const unknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "The original saved-card purchase is unconfirmed.",
  });
const readStripe = <A>(read: () => Promise<A>) => Effect.tryPromise({ try: read, catch: unknown });

const checkAcceptedPurchase = Effect.fnUntraced(function* (
  state: Effect.Success<ReturnType<typeof readCheckoutOwnership>>,
  identity: {
    readonly accountId: string;
    readonly livemode: boolean;
    readonly subscriptionId?: string | undefined;
    readonly stripeCustomerId?: string | undefined;
    readonly planVersionId?: string | undefined;
    readonly request?: PurchaseActionIdentity | undefined;
    readonly metadataRequestId?: string | null | undefined;
    readonly requestKey?: string | null | undefined;
    readonly type?: string | undefined;
  },
) {
  const requestId = yield* Effect.try({
    try: () => purchaseActionRequestId(state.operation, "createSubscription"),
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
        (state.action && !sameCheckoutRequest(state.action, identity.request)))) ||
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
      readonly closed?: boolean | undefined;
    },
    SynzaError | JazzError
  > {
    const current = yield* readCheckoutOwnership(tx, options.tables, state.operation.id);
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
      request: state.action,
    });
    return { changed: false, result: acceptedResult };
  });

// @lat: [[billingReads#Financial responsibilities]]
// Saved-method summaries do not identify the default card. Verify the live
// Customer and its default method in the bound account and mode before admission.
export const eligibleDefaultCard = Effect.fnUntraced(function* (
  connection: Connection,
  stripeCustomerId: string,
) {
  const customer = yield* readStripe(() =>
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
  const method = yield* readStripe(() =>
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
  request: PurchaseActionIdentity,
) {
  return (
    subscription.object === "subscription" &&
    !!subscription.id &&
    subscription.livemode === request.livemode &&
    resourceId(subscription.customer) === state.stripeCustomerId &&
    subscription.collection_method === "charge_automatically" &&
    resourceId(subscription.default_payment_method) === state.operation.pendingTargetId &&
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
  original: PurchaseActionIdentity,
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
          original.step !== "createSubscription" ||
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
        !state.action ||
        !sameCheckoutRequest(state.action, original) ||
        state.action.step !== "createSubscription" ||
        !matchesCreation(subscription, state, state.action)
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
  const request = state.action;
  if (
    request?.step !== "createSubscription" ||
    request.accountId !== connection.accountId ||
    request.livemode !== connection.livemode
  )
    return yield* Effect.fail(unknown());
  if (state.operation.subscriptionId) return state.operation.subscriptionId;
  const matches = yield* readStripe(async () => {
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

const readDirectRequest = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Options["tables"],
  operationId: string,
) {
  const state = yield* readCheckoutOwnership(tx, tables, operationId);
  if (state.operation.outcome === "accepted") return { state, request: undefined };
  const purchase = yield* readCheckoutPurchase(tx, tables, operationId);
  return { state, request: yield* readPurchaseRequest(tx, tables, purchase.operation) };
});

const sendCreation = Effect.fnUntraced(function* (
  options: Options,
  operationId: string,
  request: PurchaseRequest,
) {
  const { state, request: current } = yield* checkoutTransaction(options, (tx) =>
    readDirectRequest(tx, options.tables, operationId),
  );
  if (state.operation.outcome === "accepted") {
    yield* checkAcceptedPurchase(state, { ...request, request });
    yield* finishCheckoutSender(options, operationId, request.requestId, crypto.randomUUID());
    return state.operation.subscriptionId!;
  }
  if (
    state.customer.removalId !== null ||
    state.operation.outcome !== "unresolved" ||
    !current ||
    current.senderRevision !== null ||
    !samePurchaseRequest(request, current) ||
    current.step !== "createSubscription"
  )
    return yield* Effect.fail(unknown());
  const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig, request);
  const sent = yield* Effect.result(
    readStripe(() =>
      stripe.subscriptions.create(request.parameters, {
        ...stripeRequestOptions,
        idempotencyKey: request.requestId,
      }),
    ),
  );
  yield* finishCheckoutSender(options, operationId, request.requestId, crypto.randomUUID());
  if (sent._tag === "Failure") {
    const completed = yield* checkoutTransaction(options, (tx) =>
      readCheckoutOwnership(tx, options.tables, operationId),
    );
    if (completed.operation.outcome === "accepted") {
      yield* checkAcceptedPurchase(completed, { ...request, request });
      return completed.operation.subscriptionId!;
    }
  }
  const subscription = yield* Effect.fromResult(sent);
  yield* checkpointCreation(options, operationId, request, subscription);
  return subscription.id;
}, Effect.uninterruptible);

export const continueDirectPurchase = Effect.fnUntraced(function* (
  options: Options,
  operationId: string,
  ownsSend: boolean,
) {
  const { state, request } = yield* checkoutTransaction(options, (tx) =>
    readDirectRequest(tx, options.tables, operationId),
  );
  if (state.operation.outcome === "accepted")
    return yield* checkoutTransaction(options, acceptedReplay(options, state));
  if (request?.step !== "createSubscription") return yield* Effect.fail(unknown());
  const connection = yield* connectStripeCustomer(options).pipe(
    Effect.mapError(billingOperationError),
  );
  let subscriptionId = ownsSend
    ? yield* sendCreation(options, operationId, request)
    : yield* recoverDirectCreation(options, operationId, connection);
  if (!subscriptionId) {
    const retry = yield* checkoutTransaction(options, (tx) =>
      Effect.gen(function* () {
        const { state: current, request: retained } = yield* readDirectRequest(
          tx,
          options.tables,
          operationId,
        );
        if (current.operation.outcome === "accepted")
          return { replay: current, request: undefined };
        const now = yield* DateTime.nowAsDate;
        if (
          current.customer.removalId !== null ||
          current.operation.outcome !== "unresolved" ||
          !retained ||
          !samePurchaseRequest(request, retained) ||
          !retained.senderRevision ||
          retained.senderRevision !== request.senderRevision ||
          retained.observedResourceId !== undefined ||
          !isWithinStripeRetryWindow(retained.firstAttemptAt, now.getTime())
        )
          return undefined;
        yield* tx.update(options.tables.synza_stripe_subscription, current.operation.stripeId, {
          pendingSenderRevision: null,
        });
        return { replay: undefined, request: { ...retained, senderRevision: null } };
      }),
    );
    if (retry?.replay)
      return yield* checkoutTransaction(options, acceptedReplay(options, retry.replay));
    if (retry?.request) subscriptionId = yield* sendCreation(options, operationId, retry.request);
  }
  if (!subscriptionId) return yield* Effect.fail(unknown());
  const accept = yield* prepareDirectPurchase(options, operationId);
  const accepted = yield* checkoutTransaction(options, accept);
  if ("closed" in accepted && accepted.closed)
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The original Subscription expired unpaid." }),
    );
  return accepted;
});

// @lat: [[stripeExecution#Completion and recovery]]
// Notifications resume the retained purchase. They do not create another
// Subscription or turn an incomplete payment into Checkout.
export const prepareDirectPurchase = Effect.fnUntraced(function* (
  options: Options,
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
    return acceptedReplay(options, ownership);
  }
  const connection = yield* connectStripeCustomer(options).pipe(
    Effect.mapError(billingOperationError),
  );
  if (
    expected &&
    (connection.accountId !== expected.accountId || connection.livemode !== expected.livemode)
  )
    return yield* Effect.fail(unknown());
  const original = ownership.action;
  if (
    !ownership.operation.subscriptionId &&
    original?.step === "createSubscription" &&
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
    // A later GET supplies missing result fields, not the causal proof. Keep
    // active sender inputs until its own completion fence retires them.
    const created = yield* readStripe(() =>
      connection.stripe.subscriptions.retrieve(expected.subscriptionId, {}, stripeRequestOptions),
    );
    yield* checkpointCreation(options, operationId, original, created);
  }
  const recoveredSubscriptionId = yield* recoverDirectCreation(options, operationId, connection);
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
  if (prepared.accepted) {
    yield* checkAcceptedPurchase(prepared.state, {
      ...connection,
      subscriptionId: recoveredSubscriptionId,
      stripeCustomerId: ownership.stripeCustomerId ?? undefined,
      planVersionId: ownership.operation.planVersionId,
      request: original,
    });
    if (expected) yield* checkAcceptedPurchase(prepared.state, expected);
    return acceptedReplay(options, prepared.state);
  }
  const state = prepared.state;
  const { operation, target, mapping, stripeCustomerId } = state;
  if (
    state.customer.removalId !== null ||
    operation.outcome !== "unresolved" ||
    state.action?.step !== "createSubscription" ||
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
          expected.metadataRequestId !== state.action.requestId) ||
        (expected.type === "customer.subscription.created" &&
          expected.requestKey !== undefined &&
          expected.requestKey !== state.action.requestId)))
  )
    return yield* Effect.fail(unknown());
  const subscription = yield* readStripe(() =>
    connection.stripe.subscriptions.retrieve(operation.subscriptionId!, {}, stripeRequestOptions),
  );
  if (
    subscription.id !== operation.subscriptionId ||
    subscription.livemode !== connection.livemode ||
    resourceId(subscription.customer) !== stripeCustomerId ||
    subscription.collection_method !== "charge_automatically" ||
    subscription.metadata?.[operationMetadataKey] !== operationId ||
    subscription.metadata[versionMetadataKey] !== operation.planVersionId ||
    subscription.metadata[requestMetadataKey] !== state.action.requestId ||
    subscription.metadata[productMetadataKey] !== mapping.stripeProductId
  )
    return yield* Effect.fail(unknown());
  const now = yield* DateTime.nowAsDate;
  const evidence =
    subscription.status === "incomplete_expired"
      ? undefined
      : yield* verifySubscriptionEvidence({
          stripe: connection.stripe,
          operationId,
          planVersionId: operation.planVersionId,
          stripeCustomerId,
          productId: mapping.stripeProductId,
          priceId: mapping.stripePriceId,
          terms: {
            productId: mapping.stripeProductId,
            amountMinor: target.amountMinor,
            currency: target.currency,
            interval: target.billingInterval,
            taxTreatment: target.taxTreatment,
          },
          now,
          intent: {
            kind: "directInitial",
            subscriptionId: subscription.id,
            livemode: connection.livemode,
            invoiceId,
          },
          beforeInvoiceRead: (invoiceId) =>
            checkoutTransaction(options, (tx) =>
              readInvoiceRevision(tx, options.tables, invoiceId, connection),
            ),
        });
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
    if (!expiredUnpaid || !state.action.senderRevision) return yield* Effect.fail(unknown());
  }
  if (expected && !evidence && !expiredUnpaid) return yield* Effect.fail(unknown());
  const continuation =
    !evidence && !expiredUnpaid
      ? yield* invoiceContinuation(connection.stripe, resourceId(subscription.latest_invoice), {
          stripeCustomerId,
          subscriptionId: subscription.id,
          livemode: connection.livemode,
        })
      : undefined;
  return Effect.fnUntraced(function* (tx: JazzTransaction) {
    const ownership = yield* readCheckoutOwnership(tx, options.tables, operationId);
    if (ownership.operation.outcome === "accepted") {
      yield* checkAcceptedPurchase(ownership, {
        ...connection,
        subscriptionId: subscription.id,
        stripeCustomerId,
        planVersionId: operation.planVersionId,
        request: state.action,
      });
      if (expected) yield* checkAcceptedPurchase(ownership, expected);
      return { changed: false, result: acceptedResult };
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
      yield* recordPurchaseOutcome(tx, options.tables, operationId, {
        outcome: "closedWithoutActivation",
        resultAssignmentId: null,
        terminalReason: "EXPIRED_UNPAID_SUBSCRIPTION",
      });
      yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
        ...clearPurchaseAction,
        status: "incomplete_expired",
      });
      return {
        changed: false,
        closed: true,
        result: {
          status: "pending",
          paymentUrl: null,
          requiredAction: null,
        } satisfies SubscribeResult,
      };
    }
    if (!evidence?.appliedTerms) return continuation!;
    if (evidence.status !== "active") return yield* Effect.fail(unknown());
    const selection = yield* resolveCapturedSelection(
      tx,
      options.tables,
      current.customer,
      current.operation,
    );
    if (selection.samePlan || selection.sourceVersion?.amountMinor != null)
      return yield* Effect.fail(unknown());
    const activationAt = yield* DateTime.nowAsDate;
    const assignmentId = yield* activatePaidAssignment(tx, options.tables, {
      customerRowId: current.customer.id,
      planVersionId: operation.planVersionId,
      sourceAssignmentId: operation.sourceAssignmentId,
      now: activationAt,
      verifiedCoverage: {
        startsAt: new Date(evidence.periodStartsAt),
        endsAt: new Date(evidence.periodEndsAt),
        verifiedAt: new Date(evidence.verifiedAt),
      },
    });
    yield* writeInvoiceProjection(tx, options.tables, {
      customerRowId: current.customer.id,
      invoice: evidence.invoice,
      expectedRevision: evidence.invoiceRevision,
      scope: connection,
    });
    yield* recordPurchaseOutcome(tx, options.tables, operationId, {
      outcome: "accepted",
      resultAssignmentId: assignmentId,
    });
    yield* tx.update(options.tables.synza_stripe_subscription, operation.stripeId, {
      ...retireAcceptedAction({ ...current.operation, outcome: "accepted" }),
      appliedSubscriptionItemId: evidence.appliedTerms.subscriptionItemId,
      currentPeriodStartAt: new Date(evidence.periodStartsAt),
      currentPeriodEndAt: new Date(evidence.periodEndsAt),
      observationRevision: crypto.randomUUID(),
      status: "active",
      cancelAtPeriodEnd: evidence.cancelAtPeriodEnd,
      subscriptionScheduleId: evidence.subscriptionScheduleId,
    });
    return { changed: true, result: acceptedResult };
  });
});
