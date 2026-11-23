import { DateTime, Effect, Predicate } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";
import type { RemovalCleanup, RequestStep } from "../jazz/stripe.payloads.ts";
import {
  customerRequestOptions as settings,
  customerStripeClient,
} from "./customerStripeClient.ts";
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
import { destinationFields, reconcileSync } from "./synchronizeCustomer.command.ts";

type Operation = { customerId: string; removalId: string };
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
  [...new Set(sets.flat().filter((id): id is string => id !== null))].sort();

const readOperations = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  customerId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_subscription.where({ customerId }));
  // @lat: [[stripeExecution#Customer removal coordination]]
  // An unimplemented purchase recovery path cannot be treated as closed.
  for (const row of rows) {
    const requests = yield* decodeRequests(row.retainedRequests);
    if (
      row.outcome === "unresolved" ||
      requests.some((request) => request.outcome === "unresolved")
    ) {
      return yield* unknownOutcome(
        "Stripe purchase work must be reconciled before Customer cleanup.",
      );
    }
  }
  return rows;
});

function inventoryFrom(rows: Effect.Success<ReturnType<typeof readOperations>>): Inventory {
  return {
    checkoutSessionIds: mergeIds(rows.map((row) => row.checkoutSessionId)),
    scheduleIds: mergeIds(rows.map((row) => row.subscriptionScheduleId)),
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
  const rows = yield* readOperations(tx, tables, operation.customerId);
  if (!association?.stripeCustomerId) {
    const scope = { customerId: operation.customerId };
    if (
      rows.length > 0 ||
      (yield* tx.all(tables.synza_stripe_invoice.where(scope))).length > 0 ||
      (yield* tx.all(tables.synza_stripe_payment_method.where(scope))).length > 0
    ) {
      return yield* unknownOutcome("Stripe records have no verified Customer association.");
    }
  }
  return { association, rows };
});

export const removeStripeCustomer = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  customerId: string,
  removalId: string,
) {
  const { db, tables } = options;
  const operation = { customerId, removalId };
  let state = yield* customerTransaction(db, (tx) => readRemoval(tx, tables, operation));
  if (!state.association) return;
  const sync = state.association.retainedRequests.filter(
    (request) => !state.association?.removalCleanup && request.outcome !== "confirmedFailure",
  );
  if (sync.length > 1)
    return yield* unknownOutcome("Customer has multiple retained Stripe synchronization requests.");
  if (!state.association.stripeCustomerId && sync.length === 0) return;

  const connection = yield* connectStripeCustomer(options);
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
            ? yield* customerStripeClient(options.apiKey, options.stripeConfig, request)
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

export const deleteStripeOwnedRecords = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  customerId: string,
  removalId: string,
) {
  const { association, rows } = yield* readRemoval(tx, tables, { customerId, removalId });
  const target = association?.stripeCustomerId;
  if (association && target) {
    const inventory = association.removalCleanup;
    const requests = association.retainedRequests;
    const verified = (method: string, route: string, id: string) =>
      requests.some(
        (request) =>
          matches(request, method, route, id) &&
          request.outcome === "verifiedResult" &&
          request.observedResourceId === id,
      );
    const linked = inventoryFrom(rows);
    if (
      !inventory?.discoveryComplete ||
      !ensureKnownWork(inventory, linked) ||
      requests.some((request) => request.outcome !== "verifiedResult") ||
      !verified("DELETE", routes.customer(target), target) ||
      !inventory.checkoutSessionIds.every((id) => verified("POST", routes.checkout(id), id)) ||
      !inventory.scheduleIds.every((id) => verified("POST", routes.schedule(id), id)) ||
      !inventory.subscriptionIds.every((id) => verified("GET", routes.subscription(id), id))
    ) {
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
