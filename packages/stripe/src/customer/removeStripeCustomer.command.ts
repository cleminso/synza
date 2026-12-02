import { DateTime, Effect, Predicate } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import {
  acceptUnsentCheckoutRemoval,
  reconcileCheckoutForRemoval,
} from "#checkout/purchase.service.ts";
import { isUnsentCheckout } from "#checkout/purchase.storage.ts";
import { pendingActionChanges, readPendingAction } from "#internal/pendingAction.ts";
import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeRequestOptions as settings } from "#internal/stripeRequest.ts";
import { resourceId } from "#internal/stripeResource.ts";
import { checkOperationCorrelation } from "#subscription/acceptedRequestEvidence.ts";
import { recoverScheduleCreation } from "#subscription/paidTransition.provider.ts";
import type { PurchaseOperation } from "#subscription/purchase.storage.ts";
import { clearPurchaseAction } from "#subscription/purchaseAction.model.ts";

import {
  connectStripeCustomer,
  customerPages,
  customerTransaction,
  loadError,
  readAssociation,
  requireCustomer,
  unknownOutcome,
  type CustomerConnection,
  type StripeCustomerOptions,
} from "./customer.storage.ts";
import { clearCustomerAction, type CustomerAction } from "./customerAction.model.ts";
import { reconcileSync, sameCustomerDestination } from "./syncStripeCustomer.command.ts";

type Targets = { checkoutSessionIds: string[]; scheduleIds: string[] };
type Operation = {
  customerId: string;
  removalId: string;
  stripeCustomerId?: string;
  scope?: Pick<CustomerConnection, "accountId" | "livemode">;
};
type CleanupStep = {
  readonly kind: "expireCheckout" | "cancelSchedule" | "deleteCustomer";
  readonly target: string;
  readonly verify: () => Promise<boolean>;
  readonly send: (stripe: Stripe, options: Stripe.RequestOptions) => Promise<boolean>;
};
const terminalSchedules = ["canceled", "completed", "released", "aborted"];
const unique = (ids: readonly (string | null | undefined)[]) =>
  [...new Set(ids.filter((id): id is string => !!id))].sort();
const owned = (
  row: { id: string; livemode: boolean; customer: string | { id: string } | null },
  id: string,
  customer: string,
  livemode: boolean,
) => row.id === id && row.livemode === livemode && resourceId(row.customer) === customer;
const isMissing = (error: unknown) =>
  Predicate.isObjectOrArray(error) &&
  "statusCode" in error &&
  error.statusCode === 404 &&
  "code" in error &&
  error.code === "resource_missing";

function deletionVerified(
  association: NonNullable<Effect.Success<ReturnType<typeof readAssociation>>>,
) {
  const action = association.action;
  return (
    action?.kind === "deleteCustomer" &&
    action.targetId === association.stripeCustomerId &&
    action.resultId === association.stripeCustomerId &&
    action.outcome === "verifiedResult" &&
    !!action.senderFinishedAt
  );
}

// @lat: [[stripeExecution#Customer removal coordination]]
// Cleanup verifies resource ownership and sender safety, not commercial history.
const readRemoval = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  operation: Operation,
) {
  yield* requireCustomer(tx, tables, operation.customerId, operation.removalId);
  const association = yield* readAssociation(tx, tables, operation.customerId);
  if (operation.stripeCustomerId && association?.stripeCustomerId !== operation.stripeCustomerId)
    return yield* unknownOutcome("Stripe Customer changed during cleanup.");
  const action = association?.action;
  if (action?.kind === "deleteCustomer" && action.targetId !== association?.stripeCustomerId)
    return yield* unknownOutcome("The admitted Stripe Customer deletion target changed.");
  if (action && operation.scope && !sameCustomerDestination(action, operation.scope))
    return yield* unknownOutcome("Stripe cleanup destination changed.");
  const rows = yield* tx.all(
    tables.synza_stripe_subscription.where({ customerId: operation.customerId }),
  );
  // DELETE is the durable prerequisite barrier. Do not rediscover or reconstruct
  // commercial history after its admission.
  if (action?.kind === "deleteCustomer") return { association, rows };
  for (const row of rows) {
    yield* checkOperationCorrelation(row).pipe(
      Effect.mapError(() => unknownOutcome("Original purchase correlation is invalid.")),
    );
    if (operation.scope && row.accountId !== null && !sameCustomerDestination(row, operation.scope))
      return yield* unknownOutcome("Original purchase destination changed.");
    const sender = yield* Effect.try({
      try: () => readPendingAction(row),
      catch: () => unknownOutcome("Original purchase sender evidence is invalid."),
    });
    if (sender) {
      if (
        !operation.scope ||
        !sameCustomerDestination(row, operation.scope) ||
        sender.apiVersion !== settings.apiVersion ||
        !sender.senderFinishedAt ||
        sender.senderFinishedAt.getTime() < sender.firstAttemptAt.getTime()
      )
        return yield* unknownOutcome("Stripe purchase sender safety is unconfirmed.");
      if (!row.pendingActionKind)
        return yield* unknownOutcome("Original purchase action kind is missing.");
      if (row.pendingActionKind === "checkout") {
        if (!row.checkoutSessionId)
          return yield* unknownOutcome("Original Checkout creation is unconfirmed.");
      } else {
        if (!row.requestKey || !row.sourceAssignmentId || !row.sourceSubscriptionId)
          return yield* unknownOutcome("Original paid operation ownership is incomplete.");
        if (row.pendingActionKind === "createSchedule" && !row.originalScheduleId)
          return yield* unknownOutcome("Original schedule creation is unconfirmed.");
        if (row.pendingActionKind === "releaseSchedule" && !row.pendingTargetId)
          return yield* unknownOutcome("Original schedule release target is missing.");
      }
    } else if (
      row.outcome === "unresolved" &&
      !isUnsentCheckout(row) &&
      (!row.requestKey || !row.sourceSubscriptionId || !row.sourceAssignmentId)
    )
      return yield* unknownOutcome("Original purchase work is unconfirmed.");
    if (
      !association?.stripeCustomerId &&
      !isUnsentCheckout(row) &&
      !(row.outcome === "terminalUnpaid" && row.outcomeReason === "REMOVAL_BEFORE_CHECKOUT") &&
      (row.checkoutSessionId || row.subscriptionId || row.sourceSubscriptionId || sender)
    )
      return yield* unknownOutcome("Stripe records have no verified Customer association.");
  }
  if (
    !association?.stripeCustomerId &&
    ((yield* tx.all(tables.synza_stripe_invoice.where({ customerId: operation.customerId })))
      .length ||
      (yield* tx.all(
        tables.synza_stripe_payment_method.where({ customerId: operation.customerId }),
      )).length)
  )
    return yield* unknownOutcome("Stripe records have no verified Customer association.");
  return { association, rows };
});

function linkedTargets(rows: readonly PurchaseOperation[], action?: CustomerAction): Targets {
  return {
    checkoutSessionIds: unique([
      ...rows.map((row) => row.checkoutSessionId),
      action?.kind === "expireCheckout" ? action.targetId : null,
    ]),
    scheduleIds: unique([
      ...rows.flatMap((row) => [
        row.subscriptionScheduleId,
        row.originalScheduleId,
        row.pendingActionKind === "releaseSchedule" ? row.pendingTargetId : null,
      ]),
      action?.kind === "cancelSchedule" ? action.targetId : null,
    ]),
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

export const prepareStripeCustomerRemoval = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  customerId: string,
  removalId: string,
) {
  const { db, tables } = options;
  const operation: Operation = { customerId, removalId };
  let association = yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      yield* requireCustomer(tx, tables, customerId, removalId);
      return yield* readAssociation(tx, tables, customerId);
    }),
  );
  let connection =
    association?.stripeCustomerId || association?.action
      ? yield* connectStripeCustomer(options)
      : undefined;
  if (connection) operation.scope = connection;
  if (association?.stripeCustomerId) operation.stripeCustomerId = association.stripeCustomerId;
  const accept = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const current = yield* readRemoval(tx, tables, operation);
    if (current.association?.stripeCustomerId && !deletionVerified(current.association))
      return yield* unknownOutcome("Required Stripe cleanup evidence is incomplete.");
    if (
      !current.association?.stripeCustomerId &&
      current.association?.action &&
      (current.association.action.kind === "expireCheckout" ||
        current.association.action.kind === "cancelSchedule" ||
        current.association.action.outcome !== "confirmedFailure")
    )
      return yield* unknownOutcome("Stripe Customer creation is unconfirmed.");
    const now = yield* DateTime.nowAsDate;
    for (const row of current.rows) {
      if (row.outcome !== "unresolved") continue;
      if (isUnsentCheckout(row) && !row.sourceSubscriptionId)
        yield* acceptUnsentCheckoutRemoval(tx, tables, row.id).pipe(
          Effect.mapError((error) =>
            error instanceof SynzaError ? unknownOutcome(error.message) : error,
          ),
        );
      else
        yield* tx.update(tables.synza_stripe_subscription, row.id, {
          outcome: "confirmedFailure",
          outcomeReason: "CUSTOMER_REMOVED",
          outcomeRecordedAt: now,
          updatedAt: now,
        });
    }
  });
  const deleteCustomer = Effect.fnUntraced(function* (target: string, prerequisites?: Targets) {
    if (!connection) return yield* unknownOutcome("Stripe cleanup destination is unavailable.");
    const current = connection;
    yield* cleanupStep(
      options,
      operation,
      current,
      {
        kind: "deleteCustomer",
        target,
        verify: async () => {
          try {
            const row = await current.stripe.customers.retrieve(target, {}, settings);
            if (row.id !== target || (!row.deleted && row.livemode !== current.livemode))
              throw loadError();
            return row.deleted === true;
          } catch (error) {
            if (isMissing(error)) return true;
            throw error;
          }
        },
        send: async (stripe, request) => {
          const row = await stripe.customers.del(target, {}, request);
          return row.id === target && row.deleted === true;
        },
      },
      prerequisites,
    );
  });
  if (association?.action?.kind === "deleteCustomer" && association.stripeCustomerId) {
    yield* deleteCustomer(association.stripeCustomerId);
    return accept;
  }
  if (
    association?.action?.kind === "createCustomer" ||
    association?.action?.kind === "syncCustomer"
  ) {
    if (association.action.outcome !== "confirmedFailure") {
      if (!connection) return yield* unknownOutcome("Stripe destination is unavailable.");
      yield* reconcileSync(options, connection, customerId, association.action);
      association = yield* customerTransaction(db, (tx) => readAssociation(tx, tables, customerId));
    } else if (association.action.kind === "syncCustomer") {
      const original = association.action;
      // @lat: [[stripeExecution#Completion and recovery]]
      // A stopped rejection needs no profile acceptance, but must free the cleanup slot.
      yield* customerTransaction(db, (tx) =>
        Effect.gen(function* () {
          yield* requireCustomer(tx, tables, customerId, removalId);
          const current = yield* readAssociation(tx, tables, customerId);
          const action = current?.action;
          if (
            !current ||
            current.stripeCustomerId !== operation.stripeCustomerId ||
            action?.requestId !== original.requestId ||
            action.kind !== "syncCustomer" ||
            !operation.scope ||
            !sameCustomerDestination(action, operation.scope) ||
            action.targetId !== current.stripeCustomerId ||
            action.outcome !== "confirmedFailure" ||
            !action.senderFinishedAt ||
            action.senderFinishedAt.getTime() < action.firstAttemptAt.getTime()
          )
            return yield* unknownOutcome("The original rejected Stripe synchronization changed.");
          yield* tx.update(tables.synza_stripe_customer, current.id, {
            ...clearCustomerAction,
            updatedAt: yield* DateTime.nowAsDate,
          });
        }),
      );
    }
  }
  const purchases = yield* customerTransaction(db, (tx) =>
    tx.all(tables.synza_stripe_subscription.where({ customerId })),
  );
  for (const purchase of purchases) {
    if (purchase.outcome !== "unresolved" && purchase.pendingRequestId === null) continue;
    if (purchase.pendingActionKind === "createSchedule" && !purchase.originalScheduleId) {
      if (
        !connection ||
        !association?.stripeCustomerId ||
        !purchase.pendingRequestId ||
        !purchase.pendingSenderFinishedAt ||
        !sameCustomerDestination(purchase, connection)
      )
        return yield* unknownOutcome("Original schedule creation sender is unconfirmed.");
      const created = yield* recoverScheduleCreation(
        connection.stripe,
        connection.livemode,
        purchase.pendingRequestId,
      ).pipe(Effect.mapError(() => unknownOutcome("Original schedule creation is unconfirmed.")));
      if (
        !created ||
        !owned(created, created.id, association.stripeCustomerId, connection.livemode) ||
        resourceId(created.subscription) !== purchase.sourceSubscriptionId
      )
        return yield* unknownOutcome("Original schedule creation is unconfirmed.");
      yield* customerTransaction(db, (tx) =>
        Effect.gen(function* () {
          yield* requireCustomer(tx, tables, customerId, removalId);
          const rows = yield* tx.all(tables.synza_stripe_subscription.where({ id: purchase.id }));
          const current = rows[0];
          if (
            rows.length !== 1 ||
            !current ||
            current.pendingRequestId !== purchase.pendingRequestId ||
            current.pendingSenderFinishedAt?.getTime() !==
              purchase.pendingSenderFinishedAt?.getTime() ||
            current.sourceSubscriptionId !== purchase.sourceSubscriptionId ||
            current.sourceAssignmentId !== purchase.sourceAssignmentId ||
            (current.originalScheduleId !== null && current.originalScheduleId !== created.id)
          )
            return yield* unknownOutcome("Original schedule creation changed during recovery.");
          yield* tx.update(tables.synza_stripe_subscription, purchase.id, {
            originalScheduleId: created.id,
            scheduleCreateRequestId: purchase.pendingRequestId,
            ...clearPurchaseAction,
            updatedAt: yield* DateTime.nowAsDate,
          });
        }),
      );
    } else if (purchase.pendingActionKind === "checkout")
      yield* reconcileCheckoutForRemoval(options, purchase.id).pipe(
        Effect.mapError(() => unknownOutcome("Stripe purchase cleanup needs reconciliation.")),
      );
  }
  const state = yield* customerTransaction(db, (tx) => readRemoval(tx, tables, operation));
  association = state.association;
  if (!association?.stripeCustomerId) return accept;
  connection ??= yield* connectStripeCustomer(options);
  operation.scope = connection;
  operation.stripeCustomerId = association.stripeCustomerId;
  const target = association.stripeCustomerId;
  const { stripe, livemode } = connection;
  // Every discovery page must complete in this attempt before any DELETE admission.
  const discovered = yield* Effect.tryPromise({
    try: async () => {
      const customer = await stripe.customers.retrieve(target, {}, settings);
      if (customer.id !== target || customer.deleted || customer.livemode !== livemode)
        throw loadError();
      const result: Targets = { checkoutSessionIds: [], scheduleIds: [] };
      for await (const row of customerPages((starting_after) =>
        stripe.checkout.sessions.list({ customer: target, limit: 100, starting_after }, settings),
      )) {
        if (!owned(row, row.id, target, livemode)) throw loadError();
        if (row.status === "open" || row.status === "complete")
          result.checkoutSessionIds.push(row.id);
        else if (row.status !== "expired") throw loadError();
      }
      for await (const row of customerPages((starting_after) =>
        stripe.subscriptionSchedules.list(
          { customer: target, limit: 100, starting_after },
          settings,
        ),
      )) {
        if (!owned(row, row.id, target, livemode)) throw loadError();
        if (row.status === "active" || row.status === "not_started")
          result.scheduleIds.push(row.id);
        else if (!terminalSchedules.includes(row.status)) throw loadError();
      }
      return result;
    },
    catch: loadError,
  });
  const current = yield* customerTransaction(db, (tx) => readRemoval(tx, tables, operation));
  const linked = linkedTargets(current.rows, current.association?.action);
  const work = [
    ...unique([...linked.checkoutSessionIds, ...discovered.checkoutSessionIds]).map((id) => ({
      kind: "expireCheckout" as const,
      id,
    })),
    ...unique([...linked.scheduleIds, ...discovered.scheduleIds]).map((id) => ({
      kind: "cancelSchedule" as const,
      id,
    })),
  ].sort(
    (left, right) =>
      Number(right.id === current.association?.action?.targetId) -
      Number(left.id === current.association?.action?.targetId),
  );
  const completed: Targets = { checkoutSessionIds: [], scheduleIds: [] };
  for (const { kind, id } of work) {
    const terminalSession = (row: Stripe.Checkout.Session) => {
      if (!owned(row, id, target, livemode)) throw loadError();
      if (row.status === "complete" || row.status === "expired") return true;
      if (row.status === "open") return false;
      throw loadError();
    };
    const terminalSchedule = (row: Stripe.SubscriptionSchedule) => {
      if (!owned(row, id, target, livemode)) throw loadError();
      if (terminalSchedules.includes(row.status)) return true;
      if (row.status === "active" || row.status === "not_started") return false;
      throw loadError();
    };
    yield* cleanupStep(
      options,
      operation,
      connection,
      kind === "expireCheckout"
        ? {
            kind,
            target: id,
            verify: async () =>
              terminalSession(await stripe.checkout.sessions.retrieve(id, {}, settings)),
            send: async (client, request) =>
              terminalSession(await client.checkout.sessions.expire(id, {}, request)),
          }
        : {
            kind,
            target: id,
            verify: async () =>
              terminalSchedule(await stripe.subscriptionSchedules.retrieve(id, {}, settings)),
            send: async (client, request) =>
              terminalSchedule(
                await client.subscriptionSchedules.cancel(
                  id,
                  { invoice_now: false, prorate: false },
                  request,
                ),
              ),
          },
    );
    (kind === "expireCheckout" ? completed.checkoutSessionIds : completed.scheduleIds).push(id);
  }
  yield* deleteCustomer(target, completed);
  return accept;
});

const cleanupStep = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  operation: Operation,
  connection: CustomerConnection,
  step: CleanupStep,
  prerequisites?: Targets,
) {
  const { db, tables } = options;
  const read = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const { association, rows } = yield* readRemoval(tx, tables, operation);
    if (!association?.stripeCustomerId)
      return yield* unknownOutcome("Stripe Customer is unconfirmed.");
    const action = association.action;
    if (
      action &&
      (!sameCustomerDestination(action, connection) ||
        action.kind !== step.kind ||
        action.targetId !== step.target)
    )
      return yield* unknownOutcome("Another Customer action requires reconciliation.");
    if (!action && step.kind === "deleteCustomer") {
      const linked = linkedTargets(rows);
      if (
        !prerequisites ||
        association.stripeCustomerId !== step.target ||
        !linked.checkoutSessionIds.every((id) => prerequisites.checkoutSessionIds.includes(id)) ||
        !linked.scheduleIds.every((id) => prerequisites.scheduleIds.includes(id))
      )
        return yield* unknownOutcome("Stripe cleanup discovery is incomplete.");
    }
    return { association, action };
  });
  const existing = (yield* customerTransaction(db, read)).action;
  if (existing && step.kind !== "deleteCustomer" && !existing.senderFinishedAt)
    return yield* unknownOutcome("The original Stripe cleanup sender is active.");
  const observed = yield* Effect.tryPromise({ try: step.verify, catch: loadError });
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      const admitted = yield* customerTransaction(db, (tx) =>
        Effect.gen(function* () {
          const current = yield* read(tx);
          if (step.kind !== "deleteCustomer" && current.action?.requestId !== existing?.requestId)
            return yield* unknownOutcome(
              "The original cleanup action changed during verification.",
            );
          if (current.action)
            return {
              action: current.action,
              ownsSend: step.kind === "deleteCustomer" && !observed,
              firstAttemptAt: undefined,
            };
          const now = yield* DateTime.nowAsDate;
          const identity = {
            requestId: crypto.randomUUID(),
            targetId: step.target,
            accountId: connection.accountId,
            livemode: connection.livemode,
            senderFinishedAt: observed ? now : null,
          };
          const action: CustomerAction =
            step.kind === "deleteCustomer"
              ? {
                  ...identity,
                  kind: step.kind,
                  outcome: observed ? "verifiedResult" : "unresolved",
                  apiVersion: settings.apiVersion,
                  recipeVersion: 1,
                  firstAttemptAt: now,
                  resultId: observed ? step.target : null,
                  email: null,
                  name: null,
                  metadata: null,
                  removedMetadataKeys: [],
                }
              : { ...identity, kind: step.kind };
          yield* tx.update(tables.synza_stripe_customer, current.association.id, {
            ...clearCustomerAction,
            ...(action.kind === "deleteCustomer"
              ? { ...pendingActionChanges(action), pendingResultId: action.resultId }
              : {
                  pendingRequestId: action.requestId,
                  pendingSenderFinishedAt: action.senderFinishedAt,
                }),
            pendingActionKind: action.kind,
            pendingTargetId: action.targetId,
            pendingAccountId: action.accountId,
            pendingLivemode: action.livemode,
            updatedAt: now,
          });
          return { action, ownsSend: !observed, firstAttemptAt: now };
        }),
      );
      let verified = observed;
      if (!verified && admitted.ownsSend) {
        const client =
          step.kind === "deleteCustomer"
            ? connection.stripe
            : yield* makeStripeClient(options.apiKey, options.stripeConfig, {
                firstAttemptAt: admitted.firstAttemptAt,
              });
        verified = yield* Effect.tryPromise(() =>
          step.send(client, {
            ...settings,
            ...(step.kind === "deleteCustomer"
              ? {}
              : { idempotencyKey: admitted.action.requestId }),
          }),
        ).pipe(Effect.orElseSucceed(() => false));
      }
      if (admitted.ownsSend || (verified && step.kind === "deleteCustomer"))
        yield* customerTransaction(db, (tx) =>
          Effect.gen(function* () {
            const current = yield* read(tx);
            if (current.action?.requestId !== admitted.action.requestId)
              return yield* unknownOutcome("The original cleanup action changed.");
            yield* tx.update(tables.synza_stripe_customer, current.association.id, {
              pendingSenderFinishedAt: yield* DateTime.nowAsDate,
            });
          }),
        );
      if (!verified && admitted.ownsSend)
        verified = yield* Effect.tryPromise({ try: step.verify, catch: loadError });
      if (!verified)
        return yield* unknownOutcome("The original Stripe cleanup result is unconfirmed.");
      yield* customerTransaction(db, (tx) =>
        Effect.gen(function* () {
          const current = yield* read(tx);
          if (
            current.action?.requestId !== admitted.action.requestId ||
            !current.action.senderFinishedAt
          )
            return yield* unknownOutcome("The original cleanup action changed.");
          yield* tx.update(tables.synza_stripe_customer, current.association.id, {
            ...(step.kind === "deleteCustomer"
              ? { pendingOutcome: "verifiedResult" as const, pendingResultId: step.target }
              : clearCustomerAction),
            updatedAt: yield* DateTime.nowAsDate,
          });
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
  if (
    rows.some((row) => row.outcome === "unresolved") ||
    (association?.stripeCustomerId && !deletionVerified(association)) ||
    (!association?.stripeCustomerId &&
      association?.action &&
      (association.action.kind === "expireCheckout" ||
        association.action.kind === "cancelSchedule" ||
        association.action.outcome !== "confirmedFailure"))
  )
    return yield* unknownOutcome("Required Stripe cleanup evidence is incomplete.");
  for (const row of yield* tx.all(tables.synza_stripe_invoice.where({ customerId })))
    yield* tx.delete(tables.synza_stripe_invoice, row.id);
  for (const row of yield* tx.all(tables.synza_stripe_payment_method.where({ customerId })))
    yield* tx.delete(tables.synza_stripe_payment_method, row.id);
  for (const row of rows) yield* tx.delete(tables.synza_stripe_subscription, row.id);
  if (association) yield* tx.delete(tables.synza_stripe_customer, association.id);
});
