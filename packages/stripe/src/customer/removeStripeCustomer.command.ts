import { DateTime, Effect, Option, Predicate, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";
import { SynzaError } from "synza/effect";
import type { RemovalCleanup, RequestStep } from "../jazz/stripe.payloads.ts";
import { CapturedIntentSchema, UpgradeParametersSchema } from "../jazz/stripe.payloads.ts";
import { makeStripeClient } from "../internal/stripeClient.ts";
import { stripeRequestOptions as settings } from "../internal/stripeRequest.ts";
import {
  connectStripeCustomer,
  customerPages,
  customerTransaction,
  decodeRequests,
  loadError,
  readAssociation,
  requireCustomer,
  sameDestination,
  unknownOutcome,
  type AssociationInsert,
  type CustomerConnection,
  type StripeCustomerOptions,
} from "./customer.storage.ts";
import { destinationFields, reconcileSync } from "./syncStripeCustomer.command.ts";
import {
  acceptUnsentCheckoutRemoval,
  reconcileCheckoutForRemoval,
} from "../checkout/purchase.service.ts";
import {
  checkoutRoute,
  isUnsentCheckout,
  readCheckoutPurchase,
} from "../checkout/purchase.storage.ts";
import type { PurchaseOperation } from "../subscription/purchase.storage.ts";

type CleanupScope = Pick<CustomerConnection, "accountId" | "livemode">;
type Operation = { customerId: string; removalId: string; scope?: CleanupScope };
type Inventory = Pick<RemovalCleanup, "checkoutSessionIds" | "scheduleIds" | "subscriptionIds">;
type Evidence = { readonly subscriptionIds?: readonly string[] };
type CleanupStep = {
  readonly method: "POST" | "DELETE" | "GET";
  readonly route: string;
  readonly target: string;
  readonly parameters?: RequestStep["parameters"];
  readonly verify: () => Promise<Evidence | undefined>;
  readonly send?: (stripe: Stripe, options: Stripe.RequestOptions) => Promise<Evidence | undefined>;
};

const routes = {
  checkout: (id: string) => `/v1/checkout/sessions/${id}/expire`,
  schedule: (id: string) => `/v1/subscription_schedules/${id}/cancel`,
  subscription: (id: string) => `/v1/subscriptions/${id}`,
  customer: (id: string) => `/v1/customers/${id}`,
};

const terminalScheduleStatuses = ["canceled", "completed", "released", "aborted"];
const terminalSubscriptionStatuses = ["canceled", "incomplete_expired"];

const mergeIds = (...sets: readonly (readonly (string | null)[])[]) =>
  [...new Set(sets.flat().filter(Predicate.isNotNull))].sort();

const readOperations = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  customerId: string,
  allowCheckoutCleanup = false,
  scope?: CleanupScope,
  stripeCustomerId?: string | null,
) {
  const rows = yield* tx.all(tables.synza_stripe_subscription.where({ customerId }));
  // @lat: [[stripeExecution#Customer removal coordination]]
  // An unimplemented purchase recovery path cannot be treated as closed.
  for (const row of rows) {
    const requests = yield* decodeRequests(row.retainedRequests);
    if (
      allowCheckoutCleanup &&
      scope &&
      (yield* stoppedUpgrade(tx, tables, row, rows, requests, scope))
    )
      continue;
    if (allowCheckoutCleanup && isUnsentCheckout(row)) {
      yield* readCheckoutPurchase(tx, tables, row.id).pipe(
        Effect.mapError((error) =>
          error instanceof SynzaError ? unknownOutcome(error.message) : error,
        ),
      );
      continue;
    }
    const checkout = requests.find((request) => request.route === checkoutRoute);
    const stoppedCheckout =
      allowCheckoutCleanup &&
      row.requestedTransition === "selectPlan" &&
      row.checkoutSessionId !== null &&
      checkout?.outcome === "verifiedResult" &&
      checkout.observedResourceId === row.checkoutSessionId &&
      checkout.senderFinishedAt !== undefined;
    let recoveredCheckout = stoppedCheckout && requests.length === 1;
    // @lat: [[stripeExecution#Customer removal coordination]]
    // A stopped SDK sender does not prove Stripe execution has ended. This
    // exact source-only cancellation cannot create or reactivate resources.
    // Keep its uncertainty; cleanup must independently prove both Subscriptions
    // terminal before closing the business operation or deleting its history.
    if (stoppedCheckout && requests.length === 2 && scope && checkout) {
      const cancellation = requests.find((request) => request !== checkout);
      const assignments = yield* tx.all(tables.synza_subscriptions.where({ customerId }));
      const versions = yield* tx.all(tables.synza_products);
      const source = assignments.find((assignment) => assignment.id === row.sourceAssignmentId);
      const sourceVersion = versions.find((version) => version.id === source?.planVersionId);
      const targetVersion = versions.find((version) => version.id === row.planVersionId);
      const acceptedSource = rows.some(
        (history) =>
          history.outcome === "accepted" &&
          history.resultAssignmentId === source?.id &&
          history.planVersionId === sourceVersion?.id &&
          history.subscriptionId === row.sourceSubscriptionId,
      );
      recoveredCheckout = Boolean(
        source &&
        sourceVersion &&
        targetVersion &&
        acceptedSource &&
        sourceVersion.amountMinor !== null &&
        targetVersion.amountMinor !== null &&
        sourceVersion.planId !== targetVersion.planId &&
        sourceVersion.currency !== null &&
        targetVersion.currency !== null &&
        sourceVersion.currency !== targetVersion.currency &&
        sourceVersion.groupId !== null &&
        sourceVersion.groupId === targetVersion.groupId &&
        row.subscriptionId &&
        row.sourceSubscriptionId &&
        row.subscriptionId !== row.sourceSubscriptionId &&
        checkout.parameters?.customer === stripeCustomerId &&
        cancellation &&
        cancellation.requestId !== checkout.requestId &&
        stoppedRequest(checkout, scope) &&
        stoppedSourceCancellation(cancellation, row, scope),
      );
    }
    if (
      (row.outcome === "unresolved" && !recoveredCheckout) ||
      (requests.some((request) => request.outcome === "unresolved") && !recoveredCheckout)
    ) {
      return yield* unknownOutcome(
        "Stripe purchase work must be reconciled before Customer cleanup.",
      );
    }
  }
  return rows;
});

const decodeUpgradeParameters = Schema.decodeUnknownOption(UpgradeParametersSchema, {
  onExcessProperty: "error",
});

// @lat: [[stripeExecution#Customer removal coordination]]
// These exact stopped mutations only affect existing resources. Their original
// results remain uncertain; Customer deletion and terminal source verification
// must still precede business closure. No upgrade reconciliation runs here.
const stoppedUpgrade = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  row: PurchaseOperation,
  rows: readonly PurchaseOperation[],
  requests: readonly RequestStep[],
  scope: CleanupScope,
) {
  if (
    row.requestedTransition !== "selectPlan" ||
    !row.requestKey ||
    !row.sourceAssignmentId ||
    !row.sourceSubscriptionId ||
    row.checkoutSessionId !== null ||
    row.subscriptionScheduleId !== null ||
    (row.subscriptionId !== null && row.subscriptionId !== row.sourceSubscriptionId)
  )
    return false;
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: row.customerId }),
  );
  const versions = yield* tx.all(tables.synza_products);
  const source = assignments.find((assignment) => assignment.id === row.sourceAssignmentId);
  const sourceVersion = versions.find((version) => version.id === source?.planVersionId);
  const target = versions.find((version) => version.id === row.planVersionId);
  const intent = decodeIntent(row.capturedIntent);
  const original = rows.filter(
    (history) =>
      history.id !== row.id &&
      history.outcome === "accepted" &&
      history.resultAssignmentId === source?.id &&
      history.planVersionId === sourceVersion?.id &&
      history.subscriptionId === row.sourceSubscriptionId,
  );
  // Resume can add accepted history for the same assignment and Subscription.
  // Its presence must not hide the original owner named by upgrade context.
  if (
    !source ||
    !sourceVersion ||
    !target ||
    original.length === 0 ||
    sourceVersion.amountMinor === null ||
    target.amountMinor === null ||
    target.amountMinor <= sourceVersion.amountMinor ||
    sourceVersion.planId === target.planId ||
    sourceVersion.currency === null ||
    sourceVersion.currency !== target.currency ||
    sourceVersion.billingInterval === null ||
    sourceVersion.billingInterval !== target.billingInterval ||
    sourceVersion.groupId === null ||
    sourceVersion.groupId !== target.groupId ||
    Option.isNone(intent) ||
    intent.value.planId !== target.planId
  )
    return false;
  const seen = new Set<string>();
  for (const request of requests) {
    if (!stoppedRequest(request, scope)) return false;
    const parameters = request.parameters;
    const targetId = request.targetResourceId;
    if (!parameters || !targetId) return false;
    if (request.route === `/v1/subscription_schedules/${targetId}/release`) {
      if (
        seen.has("release") ||
        request.upgradeContext !== undefined ||
        Object.keys(parameters).length !== 1 ||
        parameters.preserve_cancel_date !== true ||
        (request.observedResourceId !== undefined && request.observedResourceId !== targetId) ||
        (!(request.outcome === "verifiedResult" && request.observedResourceId === targetId) &&
          !rows.some(
            (history) =>
              history.subscriptionScheduleId === targetId &&
              history.sourceSubscriptionId === row.sourceSubscriptionId,
          ))
      )
        return false;
      seen.add("release");
      continue;
    }
    if (
      request.route !== routes.subscription(row.sourceSubscriptionId) ||
      targetId !== row.sourceSubscriptionId
    )
      return false;
    const metadata = parameters.metadata;
    if (
      !Predicate.isObject(metadata) ||
      Object.keys(metadata).length !== 4 ||
      metadata.synza_operation_id !== row.id ||
      metadata.synza_plan_version_id !== row.planVersionId ||
      metadata.synza_request_id !== request.requestId
    )
      return false;
    const step = metadata.synza_transition_step;
    if (typeof step !== "string" || seen.has(step)) return false;
    seen.add(step);
    if (step === "upgrade") {
      const decoded = decodeUpgradeParameters(parameters);
      const context = request.upgradeContext;
      if (
        Option.isNone(decoded) ||
        !context ||
        !original.some((history) => history.id === context.sourceOperationId) ||
        !context.sourceInvoiceId ||
        context.periodStartsAt >= context.periodEndsAt ||
        context.billingCycleAnchor > context.periodStartsAt ||
        decoded.value.proration_date < context.periodStartsAt ||
        decoded.value.proration_date >= context.periodEndsAt ||
        !decoded.value.items[0].id ||
        !decoded.value.items[0].price ||
        (request.observedResourceId !== undefined &&
          (!request.observedResourceId.startsWith("in_") ||
            request.observedResourceId === context.sourceInvoiceId))
      )
        return false;
      continue;
    }
    if (
      request.upgradeContext !== undefined ||
      (request.observedResourceId !== undefined && request.observedResourceId !== targetId) ||
      Object.keys(parameters).length !== 2
    )
      return false;
    if (step === "clearCancellation" && parameters.cancel_at_period_end === false) continue;
    const payment = parameters.payment_settings;
    if (
      step === "configureCardCollection" &&
      Predicate.isObject(payment) &&
      Object.keys(payment).length === 1 &&
      Array.isArray(payment.payment_method_types) &&
      payment.payment_method_types.length === 1 &&
      payment.payment_method_types[0] === "card"
    )
      continue;
    return false;
  }
  return new Set(requests.map((request) => request.requestId)).size === requests.length;
});

function stoppedRequest(request: RequestStep, scope: CleanupScope) {
  return (
    request.accountId === scope.accountId &&
    request.livemode === scope.livemode &&
    request.apiVersion === settings.apiVersion &&
    request.method === "POST" &&
    request.idempotencyKey === request.requestId &&
    request.firstAttemptAt !== undefined &&
    request.senderFinishedAt !== undefined &&
    request.firstAttemptAt <= request.senderFinishedAt
  );
}

function stoppedSourceCancellation(
  request: RequestStep,
  row: PurchaseOperation,
  scope: CleanupScope,
) {
  const parameters = request.parameters;
  const metadata = parameters?.metadata;
  return (
    row.sourceSubscriptionId !== null &&
    stoppedRequest(request, scope) &&
    request.route === routes.subscription(row.sourceSubscriptionId) &&
    request.targetResourceId === row.sourceSubscriptionId &&
    (request.observedResourceId === undefined ||
      request.observedResourceId === row.sourceSubscriptionId) &&
    parameters !== undefined &&
    Object.keys(parameters).length === 2 &&
    parameters.cancel_at_period_end === true &&
    Predicate.isObject(metadata) &&
    Object.keys(metadata).length === 4 &&
    metadata.synza_operation_id === row.id &&
    metadata.synza_plan_version_id === row.planVersionId &&
    metadata.synza_request_id === request.requestId &&
    metadata.synza_transition_step === "cancelAtPeriodEnd"
  );
}

// Final deletion has no provider connection. Only verified Customer deletion
// establishes the destination; an unknown original request cannot establish it.
function verifiedCleanupScope(
  association: NonNullable<Effect.Success<ReturnType<typeof readAssociation>>>,
): CleanupScope | undefined {
  const target = association.stripeCustomerId;
  const requests = association.retainedRequests;
  const deletions = requests.filter((request) =>
    matches(request, "DELETE", routes.customer(target ?? ""), target ?? ""),
  );
  const deletion = deletions[0];
  if (
    !target ||
    deletions.length !== 1 ||
    !deletion ||
    deletion.outcome !== "verifiedResult" ||
    deletion.observedResourceId !== target ||
    !deletion.accountId ||
    deletion.livemode === undefined ||
    deletion.apiVersion !== settings.apiVersion ||
    requests.some(
      (request) =>
        request.accountId !== deletion.accountId ||
        request.livemode !== deletion.livemode ||
        request.apiVersion !== settings.apiVersion,
    )
  )
    return;
  return { accountId: deletion.accountId, livemode: deletion.livemode };
}

function inventoryFrom(rows: Effect.Success<ReturnType<typeof readOperations>>): Inventory {
  return {
    checkoutSessionIds: mergeIds(rows.map((row) => row.checkoutSessionId)),
    scheduleIds: mergeIds(
      rows.map((row) => row.subscriptionScheduleId),
      rows.flatMap((row) =>
        Array.isArray(row.retainedRequests)
          ? (row.retainedRequests as readonly RequestStep[]).flatMap((request) =>
              request.targetResourceId &&
              request.route === `/v1/subscription_schedules/${request.targetResourceId}/release`
                ? [request.targetResourceId]
                : [],
            )
          : [],
      ),
    ),
    subscriptionIds: mergeIds(
      rows.flatMap((row) => [row.subscriptionId, row.sourceSubscriptionId]),
    ),
  };
}

const readRemoval = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  operation: Operation,
) {
  yield* requireCustomer(tx, tables, operation.customerId, operation.removalId);
  const association = yield* readAssociation(tx, tables, operation.customerId);
  const scope = operation.scope ?? (association && verifiedCleanupScope(association));
  if (
    operation.scope &&
    association?.removalCleanup &&
    association.retainedRequests.some(
      (request) =>
        request.accountId !== operation.scope?.accountId ||
        request.livemode !== operation.scope?.livemode ||
        request.apiVersion !== settings.apiVersion,
    )
  ) {
    return yield* unknownOutcome("Stripe cleanup destination changed.");
  }
  const rows = yield* readOperations(
    tx,
    tables,
    operation.customerId,
    true,
    scope,
    association?.stripeCustomerId,
  );
  if (!association?.stripeCustomerId) {
    const scope = { customerId: operation.customerId };
    // @lat: [[customers#Removal]]
    // A retained local Free selection has no provider work or association to clean up.
    // Other operation records still require the original verified association.
    const versions = rows.length > 0 ? yield* tx.all(tables.synza_products) : [];
    const assignments =
      rows.length > 0 ? yield* tx.all(tables.synza_subscriptions.where(scope)) : [];
    const providerWork = rows.some((row) => {
      if (isUnsentCheckout(row) && row.sourceSubscriptionId === null) return false;
      if (
        row.outcome === "terminalUnpaid" &&
        row.outcomeReason === "REMOVAL_BEFORE_CHECKOUT" &&
        row.checkoutSessionId === null &&
        row.subscriptionId === null &&
        row.sourceSubscriptionId === null &&
        row.subscriptionScheduleId === null &&
        (row.retainedRequests === null ||
          (Array.isArray(row.retainedRequests) && row.retainedRequests.length === 0))
      )
        return false;
      const version = versions.find((candidate) => candidate.id === row.planVersionId);
      const resultMatches = assignments.some(
        (assignment) =>
          assignment.id === row.resultAssignmentId &&
          assignment.planVersionId === row.planVersionId &&
          assignment.phase !== "scheduled",
      );
      const source = assignments.find((assignment) => assignment.id === row.sourceAssignmentId);
      const sourceVersion = versions.find((candidate) => candidate.id === source?.planVersionId);
      const sourceMatches =
        row.sourceAssignmentId === null ||
        (source !== undefined &&
          sourceVersion?.amountMinor === null &&
          (source.id === row.resultAssignmentId ||
            (source.phase === "ended" &&
              version?.groupId !== null &&
              version?.groupId === sourceVersion.groupId)));
      return !resultMatches || !sourceMatches || !version || !isLocalFreeSelection(row, version);
    });
    if (
      providerWork ||
      (yield* tx.all(tables.synza_stripe_invoice.where(scope))).length > 0 ||
      (yield* tx.all(tables.synza_stripe_payment_method.where(scope))).length > 0
    ) {
      return yield* unknownOutcome("Stripe records have no verified Customer association.");
    }
  }
  return { association, rows };
});

const decodeIntent = Schema.decodeUnknownOption(CapturedIntentSchema);

function isLocalFreeSelection(
  row: Effect.Success<ReturnType<typeof readOperations>>[number],
  version: { planId: string; amountMinor: bigint | null },
) {
  const intent = decodeIntent(row.capturedIntent);
  return (
    version.amountMinor === null &&
    row.outcome === "accepted" &&
    row.requestedTransition === "selectPlan" &&
    row.requestKey !== null &&
    row.resultAssignmentId !== null &&
    row.checkoutSessionId === null &&
    row.subscriptionScheduleId === null &&
    row.subscriptionId === null &&
    row.sourceSubscriptionId === null &&
    (row.retainedRequests === null ||
      (Array.isArray(row.retainedRequests) && row.retainedRequests.length === 0)) &&
    Option.isSome(intent) &&
    intent.value.planId === version.planId
  );
}

export const removeStripeCustomer = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  customerId: string,
  removalId: string,
) {
  const accept = yield* prepareStripeCustomerRemoval(options, customerId, removalId);
  yield* customerTransaction(options.db, accept);
});

// @lat: [[stripeExecution#Customer removal coordination]]
// Cleanup owns its retained remote requests. Purchase closure can join a
// notification's final transaction; provider-record deletion remains core-owned.
export const prepareStripeCustomerRemoval = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  customerId: string,
  removalId: string,
) {
  const { db, tables } = options;
  const operation: Operation = { customerId, removalId };
  const accept = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const { association, rows } = yield* readRemoval(tx, tables, operation);
    if (association?.stripeCustomerId) {
      if (!cleanupIsVerified(association, rows))
        return yield* unknownOutcome("Required Stripe cleanup evidence is incomplete.");
    } else if (
      association?.removalCleanup ||
      association?.retainedRequests.some((request) => request.outcome !== "confirmedFailure")
    ) {
      return yield* unknownOutcome("Stripe Customer creation is unconfirmed.");
    }
    const now = yield* DateTime.nowAsDate;
    for (const row of rows) {
      if (row.outcome !== "unresolved") continue;
      if (
        isUnsentCheckout(row) &&
        !(operation.scope && (yield* stoppedUpgrade(tx, tables, row, rows, [], operation.scope)))
      ) {
        yield* acceptUnsentCheckoutRemoval(tx, tables, row.id).pipe(
          Effect.mapError((error) =>
            error instanceof SynzaError ? unknownOutcome(error.message) : error,
          ),
        );
      } else {
        // Payment may exist. Only verified cleanup closes a sent purchase; it
        // must not be relabeled as terminal unpaid or regain local access.
        yield* tx.update(tables.synza_stripe_subscription, row.id, {
          outcome: "confirmedFailure",
          outcomeReason: "CUSTOMER_REMOVED",
          outcomeRecordedAt: now,
          updatedAt: now,
        });
      }
    }
  });
  const association = yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      yield* requireCustomer(tx, tables, customerId, removalId);
      return yield* readAssociation(tx, tables, customerId);
    }),
  );
  // Establish actual provider scope before admitting the noncreating source
  // cancellation exception. A local-only removal makes no connection.
  let connection = association?.stripeCustomerId
    ? yield* connectStripeCustomer(options)
    : undefined;
  if (connection) operation.scope = connection;
  const purchases = yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      yield* requireCustomer(tx, tables, customerId, removalId);
      return yield* tx.all(tables.synza_stripe_subscription.where({ customerId }));
    }),
  );
  // Recover original Checkout identities before inventory discovery. Recovery
  // never creates a Checkout and cannot grant access to the disabled Customer.
  for (const purchase of purchases) {
    if (purchase.outcome !== "unresolved") continue;
    if (
      operation.scope &&
      (yield* customerTransaction(db, (tx) =>
        Effect.gen(function* () {
          const requests = yield* decodeRequests(purchase.retainedRequests);
          return yield* stoppedUpgrade(tx, tables, purchase, purchases, requests, operation.scope!);
        }),
      ))
    )
      continue;
    yield* reconcileCheckoutForRemoval(options, purchase.id).pipe(
      Effect.mapError(() => unknownOutcome("Stripe purchase cleanup needs reconciliation.")),
    );
  }
  let state = yield* customerTransaction(db, (tx) => readRemoval(tx, tables, operation));
  if (!state.association) return accept;
  const sync = state.association.retainedRequests.filter(
    (request) => !state.association?.removalCleanup && request.outcome !== "confirmedFailure",
  );
  if (sync.length > 1)
    return yield* unknownOutcome("Customer has multiple retained Stripe synchronization requests.");
  if (!state.association.stripeCustomerId && sync.length === 0) return accept;

  connection ??= yield* connectStripeCustomer(options);
  operation.scope = connection;
  if (sync[0]) {
    yield* reconcileSync(options, connection, customerId, sync[0]);
    state = yield* customerTransaction(db, (tx) => readRemoval(tx, tables, operation));
  }
  const target = state.association?.stripeCustomerId;
  if (!target) return yield* unknownOutcome("Stripe Customer association is unconfirmed.");
  const { stripe, livemode } = connection;
  const initialLinks = inventoryFrom(state.rows);
  const stored = state.association?.removalCleanup;
  const inventory = stored?.discoveryComplete
    ? stored
    : yield* discoverCleanupInventory(options, operation, connection, target, initialLinks);

  for (const id of inventory.checkoutSessionIds) {
    const terminal = (session: Stripe.Checkout.Session): Evidence | undefined => {
      if (!owned(session, id, target, livemode)) throw loadError();
      if (session.status === "expired") return {};
      if (session.status === "open") return undefined;
      if (session.status !== "complete") throw loadError();
      if (session.mode !== "subscription") return {};
      const subscription = stripeId(session.subscription);
      if (!subscription) throw loadError();
      return { subscriptionIds: [subscription] };
    };
    yield* cleanupStep(options, operation, connection, {
      method: "POST",
      route: routes.checkout(id),
      target: id,
      parameters: {},
      verify: async () => terminal(await stripe.checkout.sessions.retrieve(id, {}, settings)),
      send: async (client, request) =>
        terminal(await client.checkout.sessions.expire(id, {}, request)),
    });
  }
  for (const id of inventory.scheduleIds) {
    const terminal = (schedule: Stripe.SubscriptionSchedule): Evidence | undefined => {
      if (!owned(schedule, id, target, livemode)) throw loadError();
      if (schedule.status === "active" || schedule.status === "not_started") return undefined;
      if (!terminalScheduleStatuses.includes(schedule.status)) throw loadError();
      return {
        subscriptionIds: mergeIds([
          stripeId(schedule.subscription) ?? null,
          stripeId(schedule.released_subscription) ?? null,
        ]),
      };
    };
    const parameters = { invoice_now: false, prorate: false };
    yield* cleanupStep(options, operation, connection, {
      method: "POST",
      route: routes.schedule(id),
      target: id,
      parameters,
      verify: async () => terminal(await stripe.subscriptionSchedules.retrieve(id, {}, settings)),
      send: async (client, request) =>
        terminal(await client.subscriptionSchedules.cancel(id, parameters, request)),
    });
  }
  // Checkout or schedule completion can win a cleanup race. Its resulting
  // Subscriptions have already joined the inventory with the step evidence.
  const beforeDeletion = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const { association, rows } = yield* readRemoval(tx, tables, operation);
    const retained = association?.removalCleanup;
    if (!association || !retained?.discoveryComplete || association.stripeCustomerId !== target) {
      return yield* unknownOutcome("Stripe Customer cleanup inventory is missing.");
    }
    if (!ensureKnownWork(retained, inventoryFrom(rows))) {
      return yield* unknownOutcome("New Stripe work conflicts with the cleanup inventory.");
    }
    return { association, inventory: retained };
  });
  const hasDeletionStep = (requests: readonly RequestStep[]) =>
    requests.some((request) => matches(request, "DELETE", routes.customer(target), target));
  const before = yield* customerTransaction(db, beforeDeletion);
  if (!hasDeletionStep(before.association.retainedRequests)) {
    // Refresh after Checkout and schedules close; a schedule might have started during discovery.
    const discovered = yield* Effect.tryPromise({
      try: () => listSubscriptions(connection, target),
      catch: loadError,
    });
    yield* customerTransaction(db, (tx) =>
      Effect.gen(function* () {
        const { association, inventory } = yield* beforeDeletion(tx);
        if (hasDeletionStep(association.retainedRequests)) return;
        const subscriptionIds = mergeIds(inventory.subscriptionIds, discovered);
        if (subscriptionIds.length !== inventory.subscriptionIds.length) {
          yield* tx.update(tables.synza_stripe_customer, association.id, {
            removalCleanup: { ...inventory, subscriptionIds },
            updatedAt: yield* DateTime.nowAsDate,
          } satisfies Partial<AssociationInsert>);
        }
      }),
    );
  }
  yield* cleanupStep(options, operation, connection, {
    method: "DELETE",
    route: routes.customer(target),
    target,
    verify: async () => {
      try {
        const customer = await stripe.customers.retrieve(target, {}, settings);
        if (customer.id !== target) throw loadError();
        return customer.deleted === true ? {} : undefined;
      } catch (error) {
        if (isMissing(error)) return {};
        throw error;
      }
    },
    send: async (client, request) => {
      const customer = await client.customers.del(target, {}, request);
      return customer.id === target && customer.deleted === true ? {} : undefined;
    },
  });
  const { inventory: finalInventory } = yield* customerTransaction(db, beforeDeletion);
  for (const id of finalInventory.subscriptionIds) {
    yield* cleanupStep(options, operation, connection, {
      method: "GET",
      route: routes.subscription(id),
      target: id,
      verify: async () => {
        const subscription = await stripe.subscriptions.retrieve(id, {}, settings);
        return owned(subscription, id, target, livemode) &&
          terminalSubscriptionStatuses.includes(subscription.status)
          ? {}
          : undefined;
      },
    });
  }
  return accept;
});

async function listSubscriptions({ stripe, livemode }: CustomerConnection, target: string) {
  const ids: string[] = [];
  for await (const row of customerPages((starting_after) =>
    stripe.subscriptions.list(
      { customer: target, status: "all", limit: 100, starting_after },
      settings,
    ),
  )) {
    if (!owned(row, row.id, target, livemode)) throw loadError();
    if (!terminalSubscriptionStatuses.includes(row.status)) ids.push(row.id);
  }
  return ids;
}

const discoverCleanupInventory = Effect.fnUntraced(function* (
  { db, tables }: StripeCustomerOptions,
  operation: Operation,
  connection: CustomerConnection,
  target: string,
  initialLinks: Inventory,
) {
  const { stripe, livemode } = connection;
  const discovered = yield* Effect.tryPromise({
    try: async () => {
      // Before discovery, absence cannot prove deletion of the intended Customer.
      // Only a retained deletion step may reconcile against a deleted Customer.
      const customer = await stripe.customers.retrieve(target, {}, settings);
      if (customer.id !== target || customer.deleted || customer.livemode !== livemode) {
        throw loadError();
      }
      const checkoutSessionIds: string[] = [];
      const scheduleIds: string[] = [];
      for await (const session of customerPages((starting_after) =>
        stripe.checkout.sessions.list({ customer: target, limit: 100, starting_after }, settings),
      )) {
        if (!owned(session, session.id, target, livemode)) throw loadError();
        // Completed Sessions can still need purchase reconciliation.
        if (session.status === "open" || session.status === "complete")
          checkoutSessionIds.push(session.id);
        else if (session.status !== "expired") throw loadError();
      }
      for await (const schedule of customerPages((starting_after) =>
        stripe.subscriptionSchedules.list(
          { customer: target, limit: 100, starting_after },
          settings,
        ),
      )) {
        if (!owned(schedule, schedule.id, target, livemode)) throw loadError();
        if (schedule.status === "active" || schedule.status === "not_started")
          scheduleIds.push(schedule.id);
        else if (!terminalScheduleStatuses.includes(schedule.status)) throw loadError();
      }
      return {
        checkoutSessionIds,
        scheduleIds,
        subscriptionIds: await listSubscriptions(connection, target),
      };
    },
    catch: loadError,
  });
  // @lat: [[stripeSchema#Stripe tables#Customer association]]
  return yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const { association, rows } = yield* readRemoval(tx, tables, operation);
      if (!association || association.stripeCustomerId !== target) {
        return yield* unknownOutcome("Stripe Customer changed during cleanup discovery.");
      }
      if (association.removalCleanup?.discoveryComplete) return association.removalCleanup;
      const latest = inventoryFrom(rows);
      const inventory = {
        discoveryComplete: true,
        checkoutSessionIds: mergeIds(
          association.removalCleanup?.checkoutSessionIds ?? [],
          initialLinks.checkoutSessionIds,
          latest.checkoutSessionIds,
          discovered.checkoutSessionIds,
        ),
        scheduleIds: mergeIds(
          association.removalCleanup?.scheduleIds ?? [],
          initialLinks.scheduleIds,
          latest.scheduleIds,
          discovered.scheduleIds,
        ),
        subscriptionIds: mergeIds(
          association.removalCleanup?.subscriptionIds ?? [],
          initialLinks.subscriptionIds,
          latest.subscriptionIds,
          discovered.subscriptionIds,
        ),
      };
      yield* tx.update(tables.synza_stripe_customer, association.id, {
        removalCleanup: inventory,
        // Only resolved sync failures can remain when cleanup starts.
        retainedRequests: [],
        updatedAt: yield* DateTime.nowAsDate,
      } satisfies Partial<AssociationInsert>);
      return inventory;
    }),
  );
});

function stripeId(value: string | { id: string } | null | undefined) {
  return typeof value === "string" ? value : value?.id;
}

function owned(
  row: { id: string; livemode: boolean; customer: string | { id: string } | null },
  id: string,
  customer: string,
  livemode: boolean,
) {
  return row.id === id && row.livemode === livemode && stripeId(row.customer) === customer;
}

function isMissing(error: unknown) {
  return (
    Predicate.isObjectOrArray(error) &&
    "statusCode" in error &&
    error.statusCode === 404 &&
    "code" in error &&
    error.code === "resource_missing"
  );
}

function ensureKnownWork(inventory: Inventory, linked: Inventory) {
  return (
    linked.checkoutSessionIds.every((id) => inventory.checkoutSessionIds.includes(id)) &&
    linked.scheduleIds.every((id) => inventory.scheduleIds.includes(id)) &&
    linked.subscriptionIds.every((id) => inventory.subscriptionIds.includes(id))
  );
}

function matches(request: RequestStep, method: string, route: string, target: string) {
  return (
    request.method === method && request.route === route && request.targetResourceId === target
  );
}

const cleanupStep = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  operation: Operation,
  connection: CustomerConnection,
  step: CleanupStep,
) {
  const { db, tables } = options;
  const state = Effect.fnUntraced(function* (tx: JazzTransaction) {
    yield* requireCustomer(tx, tables, operation.customerId, operation.removalId);
    const association = yield* readAssociation(tx, tables, operation.customerId);
    if (!association?.removalCleanup?.discoveryComplete) {
      return yield* unknownOutcome("Stripe cleanup inventory is unconfirmed.");
    }
    if (association.retainedRequests.some((request) => !sameDestination(request, connection))) {
      return yield* unknownOutcome("Stripe cleanup destination changed.");
    }
    const candidates = association.retainedRequests.filter((request) =>
      matches(request, step.method, step.route, step.target),
    );
    if (candidates.length > 1)
      return yield* unknownOutcome("Cleanup step has multiple retained requests.");
    return { association, inventory: association.removalCleanup, request: candidates[0] };
  });
  const existing = (yield* customerTransaction(db, state)).request;
  if (existing?.outcome === "verifiedResult") return;
  const verify = (pending: boolean) =>
    Effect.tryPromise({
      try: step.verify,
      catch: pending
        ? () => unknownOutcome("The original Stripe cleanup result could not be read.")
        : loadError,
    });
  const observed = yield* verify(existing?.outcome === "unresolved");
  // @lat: [[stripeExecution#Customer removal coordination]]
  // Once this fiber admits a step, let it send and record evidence before honoring interruption.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const { request, ownsSend } = yield* customerTransaction(db, (tx) =>
        Effect.gen(function* () {
          const current = yield* state(tx);
          if (current.request) return { request: current.request, ownsSend: false };
          if (!observed && !step.send) {
            return yield* unknownOutcome("Stripe cleanup could not be confirmed.");
          }
          const now = yield* DateTime.nowAsDate;
          const requestId = crypto.randomUUID();
          const request: RequestStep = {
            requestId,
            method: step.method,
            route: step.route,
            targetResourceId: step.target,
            ...destinationFields(connection),
            apiVersion: settings.apiVersion,
            ...(step.method === "POST" ? { idempotencyKey: requestId } : {}),
            ...(step.parameters === undefined ? {} : { parameters: step.parameters }),
            ...(observed
              ? {
                  outcome: "verifiedResult",
                  observedResourceId: step.target,
                  outcomeObservedAt: now.toISOString(),
                }
              : { outcome: "unresolved", firstAttemptAt: now.toISOString() }),
          };
          yield* tx.update(tables.synza_stripe_customer, current.association.id, {
            retainedRequests: [...current.association.retainedRequests, request],
            ...discoveredSubscriptions(current.inventory, observed),
            updatedAt: now,
          } satisfies Partial<AssociationInsert>);
          return { request, ownsSend: !observed };
        }),
      );
      if (request.outcome === "verifiedResult") return;
      let verified = observed;
      if (!verified && ownsSend && step.send) {
        const send = step.send;
        const client =
          step.method === "POST"
            ? yield* makeStripeClient(options.apiKey, options.stripeConfig, request)
            : connection.stripe;
        verified = yield* Effect.tryPromise(() =>
          send(client, { ...settings, idempotencyKey: request.idempotencyKey }),
        ).pipe(Effect.orElseSucceed(() => undefined));
        if (!verified) verified = yield* verify(true);
      }
      if (!verified)
        return yield* unknownOutcome("The original Stripe cleanup result is unconfirmed.");
      const evidence = verified;
      yield* customerTransaction(db, (tx) =>
        Effect.gen(function* () {
          const current = yield* state(tx);
          if (current.request?.requestId !== request.requestId) {
            return yield* unknownOutcome("The original Stripe cleanup request changed.");
          }
          if (current.request.outcome === "verifiedResult") return;
          const now = yield* DateTime.nowAsDate;
          yield* tx.update(tables.synza_stripe_customer, current.association.id, {
            retainedRequests: current.association.retainedRequests.map((entry) =>
              entry.requestId === request.requestId
                ? {
                    ...entry,
                    outcome: "verifiedResult",
                    observedResourceId: step.target,
                    outcomeObservedAt: now.toISOString(),
                  }
                : entry,
            ),
            ...discoveredSubscriptions(current.inventory, evidence),
            updatedAt: now,
          } satisfies Partial<AssociationInsert>);
        }),
      );
    }),
  );
});

function discoveredSubscriptions(inventory: RemovalCleanup, evidence: Evidence | undefined) {
  if (!evidence?.subscriptionIds?.length) return {};
  const subscriptionIds = mergeIds(inventory.subscriptionIds, evidence.subscriptionIds);
  return { removalCleanup: { ...inventory, subscriptionIds } };
}

function cleanupIsVerified(
  association: NonNullable<Effect.Success<ReturnType<typeof readAssociation>>>,
  rows: Effect.Success<ReturnType<typeof readOperations>>,
) {
  const target = association.stripeCustomerId;
  const inventory = association.removalCleanup;
  const requests = association.retainedRequests;
  if (
    !target ||
    !inventory?.discoveryComplete ||
    !verifiedCleanupScope(association) ||
    !ensureKnownWork(inventory, inventoryFrom(rows))
  ) {
    return false;
  }
  const verified = (method: string, route: string, id: string) =>
    requests.some(
      (request) =>
        matches(request, method, route, id) &&
        request.outcome === "verifiedResult" &&
        request.observedResourceId === id,
    );
  return (
    requests.every((request) => request.outcome === "verifiedResult") &&
    verified("DELETE", routes.customer(target), target) &&
    inventory.checkoutSessionIds.every((id) => verified("POST", routes.checkout(id), id)) &&
    inventory.scheduleIds.every((id) => verified("POST", routes.schedule(id), id)) &&
    inventory.subscriptionIds.every((id) => verified("GET", routes.subscription(id), id))
  );
}

export const deleteStripeOwnedRecords = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  customerId: string,
  removalId: string,
) {
  const { association, rows } = yield* readRemoval(tx, tables, { customerId, removalId });
  const target = association?.stripeCustomerId;
  if (rows.some((row) => row.outcome === "unresolved")) {
    return yield* unknownOutcome("Stripe purchase cleanup is not complete.");
  }
  if (association && target) {
    if (!cleanupIsVerified(association, rows)) {
      return yield* unknownOutcome("Required Stripe cleanup evidence is incomplete.");
    }
  } else if (
    association?.removalCleanup ||
    association?.retainedRequests.some((request) => request.outcome !== "confirmedFailure")
  ) {
    return yield* unknownOutcome("Stripe Customer creation is unconfirmed.");
  }
  for (const row of yield* tx.all(tables.synza_stripe_invoice.where({ customerId }))) {
    yield* tx.delete(tables.synza_stripe_invoice, row.id);
  }
  for (const row of yield* tx.all(tables.synza_stripe_payment_method.where({ customerId }))) {
    yield* tx.delete(tables.synza_stripe_payment_method, row.id);
  }
  for (const row of rows) yield* tx.delete(tables.synza_stripe_subscription, row.id);
  if (association) yield* tx.delete(tables.synza_stripe_customer, association.id);
});
