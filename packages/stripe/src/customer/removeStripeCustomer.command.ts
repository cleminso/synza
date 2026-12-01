import { DateTime, Effect, Predicate, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import {
  acceptUnsentCheckoutRemoval,
  reconcileCheckoutForRemoval,
} from "#checkout/purchase.service.ts";
import {
  checkoutRoute,
  isUnsentCheckout,
  operationMetadataKey,
  readCheckoutOwnership,
  requestMetadataKey,
  versionMetadataKey,
} from "#checkout/purchase.storage.ts";
import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeRequestOptions as settings } from "#internal/stripeRequest.ts";
import { resourceId } from "#internal/stripeResource.ts";
import { RetainedRequestsReadSchema, type RequestStep } from "#jazz/stripe.payloads.ts";
import {
  checkOperationCorrelation,
  verifiedPaidRequestCorrelation,
} from "#subscription/acceptedRequestEvidence.ts";
import { recoverScheduleCreation } from "#subscription/paidTransition.provider.ts";
import type { PurchaseOperation } from "#subscription/purchase.storage.ts";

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

type CleanupScope = Pick<CustomerConnection, "accountId" | "livemode">;
type Operation = {
  customerId: string;
  removalId: string;
  scope?: CleanupScope;
  stripeCustomerId?: string;
};
type Targets = { checkoutSessionIds: string[]; scheduleIds: string[] };
type Association = NonNullable<Effect.Success<ReturnType<typeof readAssociation>>>;
type CleanupStep = {
  readonly method: "POST" | "DELETE";
  readonly route: string;
  readonly target: string;
  readonly verify: () => Promise<boolean>;
  readonly send: (stripe: Stripe, options: Stripe.RequestOptions) => Promise<boolean>;
};

const routes = {
  checkout: (id: string) => `/v1/checkout/sessions/${id}/expire`,
  schedule: (id: string) => `/v1/subscription_schedules/${id}/cancel`,
  subscription: (id: string) => `/v1/subscriptions/${id}`,
  customer: (id: string) => `/v1/customers/${id}`,
};
const terminalScheduleStatuses = ["canceled", "completed", "released", "aborted"];
const sameRequests = Schema.toEquivalence(RetainedRequestsReadSchema);
const mergeIds = (...sets: readonly (readonly (string | null)[])[]) =>
  [...new Set(sets.flat().filter(Predicate.isNotNull))].sort();

function matches(request: RequestStep, method: string, route: string, target: string) {
  return (
    request.method === method && request.route === route && request.targetResourceId === target
  );
}

function deletionRequest(association: Association) {
  const target = association.stripeCustomerId;
  const requests = association.retainedRequests.filter((request) =>
    matches(request, "DELETE", routes.customer(target ?? ""), target ?? ""),
  );
  return target && requests.length === 1 ? requests[0] : undefined;
}

function cleanupScope(association: Association): CleanupScope | undefined {
  const request = deletionRequest(association);
  if (
    !request?.accountId ||
    request.livemode === undefined ||
    request.apiVersion !== settings.apiVersion
  )
    return;
  return { accountId: request.accountId, livemode: request.livemode };
}

function cleanupIsVerified(association: Association) {
  const request = deletionRequest(association);
  return (
    cleanupScope(association) !== undefined &&
    request?.outcome === "verifiedResult" &&
    request.observedResourceId === association.stripeCustomerId
  );
}

function scopedOriginalRequest(request: RequestStep, scope: CleanupScope) {
  return (
    request.accountId === scope.accountId &&
    request.livemode === scope.livemode &&
    request.apiVersion === settings.apiVersion &&
    request.method === "POST" &&
    request.firstAttemptAt !== undefined
  );
}

function stoppedRequest(request: RequestStep, scope: CleanupScope) {
  return (
    scopedOriginalRequest(request, scope) &&
    request.firstAttemptAt !== undefined &&
    request.senderFinishedAt !== undefined &&
    request.firstAttemptAt <= request.senderFinishedAt
  );
}

// @lat: [[stripeExecution#Customer removal coordination]]
// Removal checks existing-resource ownership, not historical commercial terms.
// Existing-resource observations need a stopped sender. Exact original creation
// results instead identify the one resource; SDK replay cannot create another.
function stoppedExistingWork(
  row: PurchaseOperation,
  rows: readonly PurchaseOperation[],
  requests: readonly RequestStep[],
  scope: CleanupScope,
  allowUnknownCreation = false,
) {
  if (
    !row.requestKey ||
    !row.sourceAssignmentId ||
    !row.sourceSubscriptionId ||
    row.checkoutSessionId !== null ||
    (row.subscriptionId !== null && row.subscriptionId !== row.sourceSubscriptionId)
  )
    return false;
  const knownSchedules = new Set(
    rows
      .filter((history) => history.sourceSubscriptionId === row.sourceSubscriptionId)
      .flatMap((history) => (history.originalScheduleId ? [history.originalScheduleId] : [])),
  );
  const creations = requests.filter((request) => request.step === "createSchedule");
  if (creations.length > 1) return false;
  for (const request of creations) {
    if (
      !scopedOriginalRequest(request, scope) ||
      row.requestedTransition !== "selectPlan" ||
      request.route !== "/v1/subscription_schedules" ||
      request.targetResourceId !== undefined ||
      request.parameters?.from_subscription !== row.sourceSubscriptionId ||
      Object.keys(request.parameters).length !== 1 ||
      (!allowUnknownCreation &&
        (request.outcome !== "verifiedResult" || !request.observedResourceId)) ||
      (request.observedResourceId !== undefined &&
        !request.observedResourceId.startsWith("sub_sched_")) ||
      (row.originalScheduleId !== null && row.originalScheduleId !== request.observedResourceId)
    )
      return false;
    if (request.outcome === "verifiedResult" && request.observedResourceId)
      knownSchedules.add(request.observedResourceId);
  }
  const seen = new Set<string>();
  const requestIds = new Set<string>();
  for (const request of requests) {
    if (!request.step || seen.has(request.step) || requestIds.has(request.requestId)) return false;
    seen.add(request.step);
    requestIds.add(request.requestId);
    if (request.step === "createSchedule") continue;
    if (!stoppedRequest(request, scope)) return false;
    const target = request.targetResourceId;
    if (!target) return false;
    if (
      request.route === routes.subscription(row.sourceSubscriptionId) &&
      target === row.sourceSubscriptionId &&
      (request.step === "clearCancellation" ||
        (row.requestedTransition === "selectPlan" &&
          ["cancelAtPeriodEnd", "configureCardCollection", "upgrade"].includes(request.step)))
    ) {
      continue;
    }
    if (
      ((row.requestedTransition === "selectPlan" &&
        request.step === "updateSchedule" &&
        knownSchedules.has(target) &&
        request.route === `/v1/subscription_schedules/${target}`) ||
        (request.step === "releaseSchedule" &&
          request.parameters?.preserve_cancel_date === true &&
          Object.keys(request.parameters).length === 1 &&
          request.route === `/v1/subscription_schedules/${target}/release`)) &&
      (request.observedResourceId === undefined || request.observedResourceId === target)
    )
      // Clearance clears the mutable attachment. The frozen release target still
      // needs scoped Customer ownership verification in cleanup before DELETE.
      continue;
    return false;
  }
  return true;
}

const readOperations = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  customerId: string,
  scope?: CleanupScope,
  stripeCustomerId?: string | null,
) {
  const rows = yield* tx.all(tables.synza_stripe_subscription.where({ customerId }));
  for (const row of rows) {
    const requests = yield* decodeRequests(row.retainedRequests);
    yield* checkOperationCorrelation(row, requests).pipe(
      Effect.catch(() => unknownOutcome("Original purchase correlation is invalid.")),
    );
    if (
      row.outcome !== "unresolved" &&
      requests.every((request) => request.outcome !== "unresolved")
    )
      continue;
    if (scope && stoppedExistingWork(row, rows, requests, scope)) continue;
    if (isUnsentCheckout(row)) {
      yield* readCheckoutOwnership(tx, tables, row.id).pipe(
        Effect.mapError((error) =>
          error instanceof SynzaError ? unknownOutcome(error.message) : error,
        ),
      );
      continue;
    }
    const checkout = requests.find((request) => request.route === checkoutRoute);
    const checkoutMetadata = checkout?.parameters?.metadata;
    const recoveredCheckout =
      scope &&
      checkout &&
      row.requestedTransition === "selectPlan" &&
      row.checkoutSessionId !== null &&
      checkout.outcome === "verifiedResult" &&
      (checkout.observedResourceId === undefined ||
        checkout.observedResourceId === row.checkoutSessionId) &&
      scopedOriginalRequest(checkout, scope) &&
      checkout.parameters?.customer === stripeCustomerId &&
      checkout.parameters?.client_reference_id === row.id &&
      Predicate.isObject(checkoutMetadata) &&
      checkoutMetadata[operationMetadataKey] === row.id &&
      checkoutMetadata[requestMetadataKey] === checkout.requestId &&
      checkoutMetadata[versionMetadataKey] === row.planVersionId &&
      requests.every(
        (request) =>
          request === checkout ||
          (row.sourceSubscriptionId !== null &&
            stoppedRequest(request, scope) &&
            request.step === "cancelAtPeriodEnd" &&
            request.route === routes.subscription(row.sourceSubscriptionId) &&
            request.targetResourceId === row.sourceSubscriptionId &&
            (request.observedResourceId === undefined ||
              request.observedResourceId === row.sourceSubscriptionId)),
      );
    if (
      (row.outcome === "unresolved" ||
        requests.some((request) => request.outcome === "unresolved")) &&
      !recoveredCheckout
    ) {
      return yield* unknownOutcome(
        "Stripe purchase work must be reconciled before Customer cleanup.",
      );
    }
  }
  return rows;
});

const readRemoval = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  operation: Operation,
) {
  yield* requireCustomer(tx, tables, operation.customerId, operation.removalId);
  const association = yield* readAssociation(tx, tables, operation.customerId);
  if (operation.stripeCustomerId && association?.stripeCustomerId !== operation.stripeCustomerId)
    return yield* unknownOutcome("Stripe Customer changed during cleanup.");
  if (
    association?.retainedRequests.some(
      (request) =>
        request.method === "DELETE" &&
        (!association.stripeCustomerId ||
          !matches(
            request,
            "DELETE",
            routes.customer(association.stripeCustomerId),
            association.stripeCustomerId,
          )),
    )
  )
    return yield* unknownOutcome("The admitted Stripe Customer deletion target changed.");
  const admitted = association && deletionRequest(association);
  if (
    admitted &&
    (!cleanupScope(association) ||
      (operation.scope &&
        (admitted.accountId !== operation.scope.accountId ||
          admitted.livemode !== operation.scope.livemode)))
  ) {
    return yield* unknownOutcome("Stripe cleanup destination changed.");
  }
  // DELETE admission is the durable prerequisite barrier. Do not reconstruct it.
  const rows = admitted
    ? yield* tx.all(tables.synza_stripe_subscription.where({ customerId: operation.customerId }))
    : yield* readOperations(
        tx,
        tables,
        operation.customerId,
        operation.scope,
        association?.stripeCustomerId,
      );
  if (!association?.stripeCustomerId) {
    const scope = { customerId: operation.customerId };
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
      return (
        !version ||
        version.amountMinor !== null ||
        row.outcome !== "accepted" ||
        row.requestedTransition !== "selectPlan" ||
        row.checkoutSessionId !== null ||
        row.subscriptionScheduleId !== null ||
        row.subscriptionId !== null ||
        row.sourceSubscriptionId !== null ||
        !(
          row.retainedRequests === null ||
          (Array.isArray(row.retainedRequests) && row.retainedRequests.length === 0)
        ) ||
        !assignments.some(
          (assignment) =>
            assignment.id === row.resultAssignmentId &&
            assignment.planVersionId === row.planVersionId &&
            assignment.phase !== "scheduled",
        )
      );
    });
    if (
      providerWork ||
      (yield* tx.all(tables.synza_stripe_invoice.where(scope))).length > 0 ||
      (yield* tx.all(tables.synza_stripe_payment_method.where(scope))).length > 0
    )
      return yield* unknownOutcome("Stripe records have no verified Customer association.");
  }
  return { association, rows };
});

function cleanupTargets(
  rows: readonly PurchaseOperation[],
  requests: readonly RequestStep[],
): Targets {
  const purchaseRequests = rows.flatMap((row) =>
    Array.isArray(row.retainedRequests) ? (row.retainedRequests as readonly RequestStep[]) : [],
  );
  return {
    checkoutSessionIds: mergeIds(
      rows.map((row) => row.checkoutSessionId),
      requests.flatMap((request) =>
        request.targetResourceId &&
        matches(
          request,
          "POST",
          routes.checkout(request.targetResourceId),
          request.targetResourceId,
        )
          ? [request.targetResourceId]
          : [],
      ),
    ),
    scheduleIds: mergeIds(
      rows.map((row) => row.subscriptionScheduleId),
      rows.map((row) => row.originalScheduleId),
      purchaseRequests.flatMap((request) => {
        const target = request.targetResourceId;
        if (target && (request.step === "updateSchedule" || request.step === "releaseSchedule"))
          return [target];
        return request.step === "createSchedule" &&
          request.outcome === "verifiedResult" &&
          request.observedResourceId
          ? [request.observedResourceId]
          : [];
      }),
      requests.flatMap((request) =>
        request.targetResourceId &&
        matches(
          request,
          "POST",
          routes.schedule(request.targetResourceId),
          request.targetResourceId,
        )
          ? [request.targetResourceId]
          : [],
      ),
    ),
  };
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
// TODO: Reassess removal guarantees and purchase-recovery ownership.
// Reduce coordination complexity, not just this file's size.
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
      if (!cleanupIsVerified(association))
        return yield* unknownOutcome("Required Stripe cleanup evidence is incomplete.");
    } else if (
      association?.retainedRequests.some((request) => request.outcome !== "confirmedFailure")
    ) {
      return yield* unknownOutcome("Stripe Customer creation is unconfirmed.");
    }
    const now = yield* DateTime.nowAsDate;
    for (const row of rows) {
      if (row.outcome !== "unresolved") continue;
      if (isUnsentCheckout(row) && row.sourceSubscriptionId === null) {
        yield* acceptUnsentCheckoutRemoval(tx, tables, row.id).pipe(
          Effect.mapError((error) =>
            error instanceof SynzaError ? unknownOutcome(error.message) : error,
          ),
        );
      } else {
        // Verified cleanup does not prove that the original purchase was unpaid.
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
  let connection = association?.stripeCustomerId
    ? yield* connectStripeCustomer(options)
    : undefined;
  if (connection) operation.scope = connection;
  if (association?.stripeCustomerId) operation.stripeCustomerId = association.stripeCustomerId;

  const deleteCustomer = Effect.fnUntraced(function* (
    target: string,
    current: CustomerConnection,
    prerequisites?: Targets,
  ) {
    yield* cleanupStep(
      options,
      operation,
      current,
      {
        method: "DELETE",
        route: routes.customer(target),
        target,
        verify: async () => {
          try {
            const customer = await current.stripe.customers.retrieve(target, {}, settings);
            if (
              customer.id !== target ||
              (!customer.deleted && customer.livemode !== current.livemode)
            )
              throw loadError();
            return customer.deleted === true;
          } catch (error) {
            if (isMissing(error)) return true;
            throw error;
          }
        },
        send: async (client, request) => {
          const customer = await client.customers.del(target, {}, request);
          return customer.id === target && customer.deleted === true;
        },
      },
      prerequisites,
    );
  });
  if (association?.stripeCustomerId && deletionRequest(association) && connection) {
    yield* deleteCustomer(association.stripeCustomerId, connection);
    return accept;
  }

  const purchases = yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      yield* requireCustomer(tx, tables, customerId, removalId);
      return yield* tx.all(tables.synza_stripe_subscription.where({ customerId }));
    }),
  );
  for (const purchase of purchases) {
    if (purchase.outcome !== "unresolved") continue;
    if (connection && (yield* recoverPaidRemoval(options, operation, connection, purchase.id)))
      continue;
    yield* reconcileCheckoutForRemoval(options, purchase.id).pipe(
      Effect.mapError(() => unknownOutcome("Stripe purchase cleanup needs reconciliation.")),
    );
  }
  let state = yield* customerTransaction(db, (tx) => readRemoval(tx, tables, operation));
  if (!state.association) return accept;
  const sync = state.association.retainedRequests.filter(
    (request) =>
      request.method === "POST" &&
      (request.route === "/v1/customers" ||
        request.route === routes.customer(state.association!.stripeCustomerId ?? "")) &&
      request.outcome !== "confirmedFailure",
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
  operation.stripeCustomerId = target;
  const { stripe, livemode } = connection;
  // All pages must complete in this attempt. Partial discovery cannot admit DELETE.
  const discovered = yield* Effect.tryPromise({
    try: async () => {
      const customer = await stripe.customers.retrieve(target, {}, settings);
      if (customer.id !== target || customer.deleted || customer.livemode !== livemode)
        throw loadError();
      const checkoutSessionIds: string[] = [];
      const scheduleIds: string[] = [];
      for await (const session of customerPages((starting_after) =>
        stripe.checkout.sessions.list({ customer: target, limit: 100, starting_after }, settings),
      )) {
        if (!owned(session, session.id, target, livemode)) throw loadError();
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
      return { checkoutSessionIds, scheduleIds };
    },
    catch: loadError,
  });
  const targets = yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readRemoval(tx, tables, operation);
      if (current.association?.stripeCustomerId !== target)
        return yield* unknownOutcome("Stripe Customer changed during cleanup discovery.");
      const linked = cleanupTargets(current.rows, current.association.retainedRequests);
      return {
        checkoutSessionIds: mergeIds(linked.checkoutSessionIds, discovered.checkoutSessionIds),
        scheduleIds: mergeIds(linked.scheduleIds, discovered.scheduleIds),
      };
    }),
  );
  for (const id of targets.checkoutSessionIds) {
    const terminal = (session: Stripe.Checkout.Session) => {
      if (!owned(session, id, target, livemode)) throw loadError();
      if (session.status === "expired" || session.status === "complete") return true;
      if (session.status === "open") return false;
      throw loadError();
    };
    yield* cleanupStep(options, operation, connection, {
      method: "POST",
      route: routes.checkout(id),
      target: id,
      verify: async () => terminal(await stripe.checkout.sessions.retrieve(id, {}, settings)),
      send: async (client, request) =>
        terminal(await client.checkout.sessions.expire(id, {}, request)),
    });
  }
  for (const id of targets.scheduleIds) {
    const terminal = (schedule: Stripe.SubscriptionSchedule) => {
      if (!owned(schedule, id, target, livemode)) throw loadError();
      if (schedule.status === "active" || schedule.status === "not_started") return false;
      if (terminalScheduleStatuses.includes(schedule.status)) return true;
      throw loadError();
    };
    yield* cleanupStep(options, operation, connection, {
      method: "POST",
      route: routes.schedule(id),
      target: id,
      verify: async () => terminal(await stripe.subscriptionSchedules.retrieve(id, {}, settings)),
      send: async (client, request) =>
        terminal(
          await client.subscriptionSchedules.cancel(
            id,
            { invoice_now: false, prorate: false },
            request,
          ),
        ),
    });
  }
  yield* deleteCustomer(target, connection, targets);
  return accept;
});

const recoverPaidRemoval = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  operation: Operation,
  connection: CustomerConnection,
  purchaseId: string,
) {
  const { db, tables } = options;
  const read = Effect.fnUntraced(function* (tx: JazzTransaction) {
    yield* requireCustomer(tx, tables, operation.customerId, operation.removalId);
    const association = yield* readAssociation(tx, tables, operation.customerId);
    const rows = yield* tx.all(
      tables.synza_stripe_subscription.where({ customerId: operation.customerId }),
    );
    const row = rows.find((candidate) => candidate.id === purchaseId);
    if (!row || !association?.stripeCustomerId) return;
    const requests = yield* decodeRequests(row.retainedRequests);
    yield* checkOperationCorrelation(row, requests).pipe(
      Effect.catch(() => unknownOutcome("Original purchase correlation is invalid.")),
    );
    if (!stoppedExistingWork(row, rows, requests, connection, true)) return;
    return { row, requests, target: association.stripeCustomerId };
  });
  const state = yield* customerTransaction(db, read);
  if (!state) return false;
  const create = state.requests.find((request) => request.step === "createSchedule");
  if (!create || create.outcome === "verifiedResult") return true;
  // Observe the original creation only. Removal never resends a creating POST.
  const created = yield* recoverScheduleCreation(
    connection.stripe,
    connection.livemode,
    create.requestId,
  ).pipe(Effect.mapError(() => unknownOutcome("The original schedule creation is unconfirmed.")));
  if (
    !created ||
    !created.id.startsWith("sub_sched_") ||
    !owned(created, created.id, state.target, connection.livemode) ||
    resourceId(created.subscription) !== state.row.sourceSubscriptionId ||
    (create.observedResourceId !== undefined && create.observedResourceId !== created.id)
  )
    return yield* unknownOutcome("The original schedule creation is unconfirmed.");
  yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const current = yield* read(tx);
      if (
        !current ||
        current.target !== state.target ||
        !sameRequests(current.requests, state.requests) ||
        current.row.sourceSubscriptionId !== state.row.sourceSubscriptionId ||
        current.row.sourceAssignmentId !== state.row.sourceAssignmentId ||
        current.row.requestKey !== state.row.requestKey
      )
        return yield* unknownOutcome("The original paid operation changed during recovery.");
      yield* tx.update(tables.synza_stripe_subscription, purchaseId, {
        ...(yield* Effect.try({
          try: () => verifiedPaidRequestCorrelation(current.row, create, created.id),
          catch: () => loadError(),
        })),
        retainedRequests: current.requests.map((request) =>
          request.requestId === create.requestId
            ? { ...request, outcome: "verifiedResult" as const, observedResourceId: created.id }
            : request,
        ),
        updatedAt: yield* DateTime.nowAsDate,
      });
    }),
  );
  return true;
});

function owned(
  row: { id: string; livemode: boolean; customer: string | { id: string } | null },
  id: string,
  customer: string,
  livemode: boolean,
) {
  return row.id === id && row.livemode === livemode && resourceId(row.customer) === customer;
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

const cleanupStep = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  operation: Operation,
  connection: CustomerConnection,
  step: CleanupStep,
  prerequisites?: Targets,
) {
  const { db, tables } = options;
  const state = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const { association, rows } = yield* readRemoval(tx, tables, operation);
    if (!association?.stripeCustomerId)
      return yield* unknownOutcome("Stripe Customer is unconfirmed.");
    if (
      association.retainedRequests.some(
        (request) =>
          !sameDestination(request, connection) || request.apiVersion !== settings.apiVersion,
      )
    )
      return yield* unknownOutcome("Stripe cleanup destination changed.");
    const candidates = association.retainedRequests.filter((request) =>
      matches(request, step.method, step.route, step.target),
    );
    if (candidates.length > 1)
      return yield* unknownOutcome("Cleanup step has multiple retained requests.");
    if (step.method === "POST" && deletionRequest(association) && !candidates[0])
      return yield* unknownOutcome("Customer DELETE already admitted cleanup.");
    if (step.method === "DELETE" && !candidates[0]) {
      if (!prerequisites || association.stripeCustomerId !== step.target)
        return yield* unknownOutcome("Stripe cleanup discovery is incomplete.");
      const linked = cleanupTargets(rows, association.retainedRequests);
      const verified = (route: string, target: string) =>
        association.retainedRequests.some(
          (request) =>
            matches(request, "POST", route, target) &&
            request.outcome === "verifiedResult" &&
            request.observedResourceId === target,
        );
      if (
        !linked.checkoutSessionIds.every((id) => prerequisites.checkoutSessionIds.includes(id)) ||
        !linked.scheduleIds.every((id) => prerequisites.scheduleIds.includes(id)) ||
        !prerequisites.checkoutSessionIds.every((id) => verified(routes.checkout(id), id)) ||
        !prerequisites.scheduleIds.every((id) => verified(routes.schedule(id), id))
      )
        return yield* unknownOutcome("Required Stripe cleanup evidence is incomplete.");
    }
    return { association, request: candidates[0] };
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
  // Persist the target before mutation. An admitted DELETE can be resent, but an
  // uncertain POST must use current-state proof instead of starting another send.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const { request, ownsSend } = yield* customerTransaction(db, (tx) =>
        Effect.gen(function* () {
          const current = yield* state(tx);
          if (current.request)
            return {
              request: current.request,
              ownsSend: step.method === "DELETE" && !observed,
            };
          const now = yield* DateTime.nowAsDate;
          const request: RequestStep = {
            requestId: crypto.randomUUID(),
            method: step.method,
            route: step.route,
            targetResourceId: step.target,
            ...destinationFields(connection),
            apiVersion: settings.apiVersion,
            ...(observed
              ? { outcome: "verifiedResult", observedResourceId: step.target }
              : { outcome: "unresolved", firstAttemptAt: now.toISOString() }),
          };
          yield* tx.update(tables.synza_stripe_customer, current.association.id, {
            retainedRequests: [...current.association.retainedRequests, request],
            updatedAt: now,
          } satisfies Partial<AssociationInsert>);
          return { request, ownsSend: !observed };
        }),
      );
      if (request.outcome === "verifiedResult") return;
      let verified = observed;
      if (!verified && ownsSend) {
        const client =
          step.method === "POST"
            ? yield* makeStripeClient(options.apiKey, options.stripeConfig, request)
            : connection.stripe;
        verified = yield* Effect.tryPromise(() =>
          step.send(client, {
            ...settings,
            ...(step.method === "POST" ? { idempotencyKey: request.requestId } : {}),
          }),
        ).pipe(Effect.orElseSucceed(() => false));
        if (!verified) verified = yield* verify(true);
      }
      if (!verified)
        return yield* unknownOutcome("The original Stripe cleanup result is unconfirmed.");
      yield* customerTransaction(db, (tx) =>
        Effect.gen(function* () {
          const current = yield* state(tx);
          if (current.request?.requestId !== request.requestId)
            return yield* unknownOutcome("The original Stripe cleanup request changed.");
          if (current.request.outcome === "verifiedResult") return;
          yield* tx.update(tables.synza_stripe_customer, current.association.id, {
            retainedRequests: current.association.retainedRequests.map((entry) =>
              entry.requestId === request.requestId
                ? { ...entry, outcome: "verifiedResult", observedResourceId: step.target }
                : entry,
            ),
            updatedAt: yield* DateTime.nowAsDate,
          } satisfies Partial<AssociationInsert>);
        }),
      );
    }),
  );
});

export const deleteStripeOwnedRecords = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  customerId: string,
  removalId: string,
) {
  const { association, rows } = yield* readRemoval(tx, tables, { customerId, removalId });
  if (rows.some((row) => row.outcome === "unresolved"))
    return yield* unknownOutcome("Stripe purchase cleanup is not complete.");
  if (association?.stripeCustomerId) {
    if (!cleanupIsVerified(association))
      return yield* unknownOutcome("Required Stripe cleanup evidence is incomplete.");
  } else if (
    association?.retainedRequests.some((request) => request.outcome !== "confirmedFailure")
  ) {
    return yield* unknownOutcome("Stripe Customer creation is unconfirmed.");
  }
  for (const row of yield* tx.all(tables.synza_stripe_invoice.where({ customerId })))
    yield* tx.delete(tables.synza_stripe_invoice, row.id);
  for (const row of yield* tx.all(tables.synza_stripe_payment_method.where({ customerId })))
    yield* tx.delete(tables.synza_stripe_payment_method, row.id);
  for (const row of rows) yield* tx.delete(tables.synza_stripe_subscription, row.id);
  if (association) yield* tx.delete(tables.synza_stripe_customer, association.id);
});
