import { DateTime, Effect, Predicate } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { recordPurchaseOutcome } from "synza/subscription";

import { reconcileCheckoutForRemoval } from "#checkout/purchase.service.ts";
import { isUnsentCheckout } from "#checkout/purchase.storage.ts";
import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeRequestOptions as settings } from "#internal/stripeRequest.ts";
import { resourceId } from "#internal/stripeResource.ts";
import { recoverDirectCreation } from "#subscription/directPurchase.service.ts";
import { recoverScheduleCreation } from "#subscription/paidTransition.provider.ts";
import {
  checkOperationCorrelation,
  clearanceReached,
  clearPurchaseAction,
  purchaseActionRequestId,
  readPurchaseSender,
  readPurchaseOperations,
} from "#subscription/purchase.storage.ts";
import { readPurchaseLinks, type PurchaseLink } from "#subscription/purchaseReader.storage.ts";

import {
  clearCustomerAction,
  connectStripeCustomer,
  customerPages,
  customerTransaction,
  loadError,
  readAssociation,
  requireCustomer,
  unknownOutcome,
  type CustomerConnection,
  type CustomerAction,
  type StripeCustomerOptions,
} from "./customer.storage.ts";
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
  if (association && operation.scope && !sameCustomerDestination(association, operation.scope))
    return yield* unknownOutcome("Stripe cleanup destination changed.");
  // DELETE is the durable prerequisite barrier. Do not rediscover or reconstruct
  // commercial history after its admission.
  if (action?.phase === "deleteRequested" || action?.phase === "deleteVerified") {
    const rows = yield* readPurchaseLinks(tx, tables, { customerId: operation.customerId }).pipe(
      Effect.mapError(() => unknownOutcome("Original purchase ownership is invalid.")),
    );
    for (const row of rows) {
      if (
        row.clearancePhase === "removalBeforeCheckout" &&
        !isUnsentCheckout({ ...row, requestedTransition: "selectPlan" })
      )
        return yield* unknownOutcome("Never-sent Checkout proof contradicts retained work.");
    }
    return { association, deleteAdmitted: true as const, rows };
  }
  const rows = yield* readPurchaseOperations(tx, tables, { customerId: operation.customerId }).pipe(
    Effect.mapError(() => unknownOutcome("Original purchase evidence is invalid.")),
  );
  for (const row of rows) {
    yield* checkOperationCorrelation(row).pipe(
      Effect.mapError(() => unknownOutcome("Original purchase correlation is invalid.")),
    );
    if (operation.scope && row.accountId !== null && !sameCustomerDestination(row, operation.scope))
      return yield* unknownOutcome("Original purchase destination changed.");
    const sender = yield* Effect.try({
      try: () => readPurchaseSender(row),
      catch: () => unknownOutcome("Original purchase sender evidence is invalid."),
    });
    if (sender) {
      if (
        !operation.scope ||
        !sameCustomerDestination(row, operation.scope) ||
        !sender.senderRevision
      )
        return yield* unknownOutcome("Stripe purchase sender safety is unconfirmed.");
      if (!row.pendingKind)
        return yield* unknownOutcome("Original purchase action kind is missing.");
      if (row.pendingKind === "checkout") {
        if (!row.checkoutSessionId)
          return yield* unknownOutcome("Original Checkout creation is unconfirmed.");
      } else if (row.pendingKind === "createSubscription") {
        if (!row.subscriptionId)
          return yield* unknownOutcome("Original Subscription creation is unconfirmed.");
      } else {
        if (!row.requestKey || !row.sourceAssignmentId || !row.sourceSubscriptionId)
          return yield* unknownOutcome("Original paid operation ownership is incomplete.");
        if (row.pendingKind === "createSchedule" && !row.originalScheduleId)
          return yield* unknownOutcome("Original schedule creation is unconfirmed.");
        if (row.pendingKind === "releaseSchedule" && !row.pendingTargetId)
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
      !(
        row.outcome === "closedWithoutActivation" &&
        row.terminalReason === "REMOVAL_BEFORE_CHECKOUT"
      ) &&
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
  return { association, rows, deleteAdmitted: false as const };
});

function linkedTargets(rows: readonly PurchaseLink[], action?: CustomerAction): Targets {
  return {
    checkoutSessionIds: unique([
      ...rows.map((row) => row.checkoutSessionId),
      action?.phase === "expireCheckout" ? action.targetId : null,
    ]),
    scheduleIds: unique([
      ...rows.flatMap((row) => [
        row.subscriptionScheduleId,
        row.originalScheduleId,
        // readRemoval validates scope and sender stop. Retained clearance is
        // not unfinished cleanup and must not rediscover an external schedule.
        row.pendingKind === "releaseSchedule" && !clearanceReached(row, "scheduleReleased")
          ? row.pendingTargetId
          : null,
      ]),
      action?.phase === "cancelSchedule" ? action.targetId : null,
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
    if (
      current.association?.stripeCustomerId &&
      current.association.action?.phase !== "deleteVerified"
    )
      return yield* unknownOutcome("Required Stripe cleanup evidence is incomplete.");
    if (!current.association?.stripeCustomerId && current.association?.action)
      return yield* unknownOutcome("Stripe Customer creation is unconfirmed.");
    const unsentCheckoutIds = current.deleteAdmitted
      ? current.rows
          .filter((row) => row.clearancePhase === "removalBeforeCheckout")
          .map((row) => row.id)
      : current.rows
          .filter((row) => isUnsentCheckout(row) && !row.sourceSubscriptionId)
          .map((row) => row.id);
    for (const row of current.rows) {
      if (row.outcome !== "unresolved") continue;
      const unsent = unsentCheckoutIds.includes(row.id);
      yield* recordPurchaseOutcome(tx, tables, row.id, {
        outcome: "closedWithoutActivation",
        resultAssignmentId: row.resultAssignmentId,
        terminalReason: unsent ? "REMOVAL_BEFORE_CHECKOUT" : "CUSTOMER_REMOVED",
      });
      if (unsent)
        yield* tx.update(tables.synza_stripe_subscription, row.stripeId, { clearancePhase: null });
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
  if (
    (association?.action?.phase === "deleteRequested" ||
      association?.action?.phase === "deleteVerified") &&
    association.stripeCustomerId
  ) {
    yield* deleteCustomer(association.stripeCustomerId);
    return accept;
  }
  if (
    association?.action?.phase === "createCustomer" ||
    association?.action?.phase === "syncCustomer"
  ) {
    if (
      !association.action.senderStopped ||
      !connection ||
      !sameCustomerDestination(association.action, connection)
    )
      return yield* unknownOutcome(
        "The original Stripe synchronization sender or destination is unconfirmed.",
      );
    yield* reconcileSync(options, connection, customerId, association.action);
    association = yield* customerTransaction(db, (tx) => readAssociation(tx, tables, customerId));
  }
  const purchases = yield* customerTransaction(db, (tx) =>
    readPurchaseOperations(tx, tables, { customerId }).pipe(
      Effect.mapError(() => unknownOutcome("Original purchase evidence is invalid.")),
    ),
  );
  for (const purchase of purchases) {
    if (purchase.outcome !== "unresolved" && purchase.pendingKind === null) continue;
    if (purchase.pendingKind === "createSchedule" && !purchase.originalScheduleId) {
      if (
        !connection ||
        !association?.stripeCustomerId ||
        !purchase.pendingSenderRevision ||
        !sameCustomerDestination(purchase, connection)
      )
        return yield* unknownOutcome("Original schedule creation sender is unconfirmed.");
      const created = yield* recoverScheduleCreation(
        connection.stripe,
        connection.livemode,
        purchaseActionRequestId(purchase, "createSchedule"),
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
          const rows = yield* readPurchaseOperations(tx, tables, { id: purchase.id }).pipe(
            Effect.mapError(() => unknownOutcome("Original purchase evidence is invalid.")),
          );
          const current = rows[0];
          if (
            rows.length !== 1 ||
            !current ||
            current.pendingKind !== purchase.pendingKind ||
            current.pendingFirstAttemptAt?.getTime() !==
              purchase.pendingFirstAttemptAt?.getTime() ||
            current.pendingSenderRevision !== purchase.pendingSenderRevision ||
            current.sourceSubscriptionId !== purchase.sourceSubscriptionId ||
            current.sourceAssignmentId !== purchase.sourceAssignmentId ||
            (current.originalScheduleId !== null && current.originalScheduleId !== created.id)
          )
            return yield* unknownOutcome("Original schedule creation changed during recovery.");
          yield* tx.update(tables.synza_stripe_subscription, current.stripeId, {
            originalScheduleId: created.id,
            scheduleCreated: true,
            ...clearPurchaseAction,
          });
        }),
      );
    } else if (purchase.pendingKind === "createSubscription") {
      if (!connection || !purchase.pendingSenderRevision)
        return yield* unknownOutcome("Original Subscription creation sender is unconfirmed.");
      const subscriptionId = yield* recoverDirectCreation(options, purchase.id, connection).pipe(
        Effect.mapError(() => unknownOutcome("Original Subscription creation is unconfirmed.")),
      );
      if (!subscriptionId)
        return yield* unknownOutcome("Original Subscription creation is unconfirmed.");
    } else if (purchase.pendingKind === "checkout")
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
  const requestedPhase = step.kind === "deleteCustomer" ? "deleteRequested" : step.kind;
  const read = Effect.fnUntraced(function* (tx: JazzTransaction) {
    const current = yield* readRemoval(tx, tables, operation);
    const { association, rows } = current;
    if (!association?.stripeCustomerId)
      return yield* unknownOutcome("Stripe Customer is unconfirmed.");
    const action = association.action;
    if (
      action &&
      (!sameCustomerDestination(action, connection) ||
        (action.phase !== requestedPhase &&
          !(step.kind === "deleteCustomer" && action.phase === "deleteVerified")) ||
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
    return {
      association,
      action,
      unsentCheckouts: current.deleteAdmitted
        ? []
        : current.rows.filter((row) => isUnsentCheckout(row) && !row.sourceSubscriptionId),
    };
  });
  const existing = (yield* customerTransaction(db, read)).action;
  if (existing?.phase === "deleteVerified") return;
  if (existing && step.kind !== "deleteCustomer" && !existing.senderStopped)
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
          const action: CustomerAction = {
            requestId: crypto.randomUUID(),
            phase: requestedPhase,
            targetId: step.target,
            accountId: connection.accountId,
            livemode: connection.livemode,
            senderStopped: observed,
          };
          // @lat: [[stripeExecution#Customer removal coordination]]
          // Retain proof before DELETE retires commercial reads; final acceptance owns closure.
          if (step.kind === "deleteCustomer")
            for (const row of current.unsentCheckouts)
              yield* tx.update(tables.synza_stripe_subscription, row.stripeId, {
                clearancePhase: "removalBeforeCheckout",
              });
          yield* tx.update(tables.synza_stripe_customer, current.association.id, {
            ...clearCustomerAction,
            pendingRequestId: action.requestId,
            pendingSenderStopped: action.senderStopped,
            pendingPhase: action.phase,
            pendingTargetId: step.kind === "deleteCustomer" ? null : action.targetId,
            accountId: action.accountId,
            livemode: action.livemode,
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
              pendingSenderStopped: true,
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
            !current.action.senderStopped
          )
            return yield* unknownOutcome("The original cleanup action changed.");
          yield* tx.update(tables.synza_stripe_customer, current.association.id, {
            ...(step.kind === "deleteCustomer"
              ? { pendingPhase: "deleteVerified" as const }
              : clearCustomerAction),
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
    (association?.stripeCustomerId && association.action?.phase !== "deleteVerified") ||
    (!association?.stripeCustomerId && association?.action)
  )
    return yield* unknownOutcome("Required Stripe cleanup evidence is incomplete.");
  for (const row of yield* tx.all(tables.synza_stripe_invoice.where({ customerId })))
    yield* tx.delete(tables.synza_stripe_invoice, row.id);
  for (const row of yield* tx.all(tables.synza_stripe_payment_method.where({ customerId })))
    yield* tx.delete(tables.synza_stripe_payment_method, row.id);
  for (const row of rows) yield* tx.delete(tables.synza_stripe_subscription, row.stripeId);
  if (association) yield* tx.delete(tables.synza_stripe_customer, association.id);
});
