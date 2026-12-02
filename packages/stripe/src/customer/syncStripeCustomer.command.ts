import { DateTime, Effect, Equivalence, Predicate } from "effect";
import type Stripe from "stripe";

import { CustomerError, isCustomerMetadata } from "synza/customer";

import { pendingActionChanges } from "#internal/pendingAction.ts";
import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";

import {
  connectStripeCustomer,
  customerPages,
  customerTransaction,
  readAssociation,
  requireCustomer,
  unknownOutcome,
  type AssociationInsert,
  type CustomerConnection,
  type StripeCustomerOptions,
} from "./customer.storage.ts";
import {
  clearCustomerAction,
  customerSyncParameters,
  type CustomerAction,
  type RetainedCustomerAction,
} from "./customerAction.model.ts";

const sameMetadata = Equivalence.Record(Equivalence.String);
const effectiveMetadata = (metadata: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== ""));
export const destinationFields = (connection: CustomerConnection) => ({
  accountId: connection.accountId,
  livemode: connection.livemode,
});
export const sameCustomerDestination = (
  action: { readonly accountId: string | null; readonly livemode: boolean | null },
  connection: { readonly accountId: string; readonly livemode: boolean },
) => action.accountId === connection.accountId && action.livemode === connection.livemode;

// @lat: [[stripe#Customer lifecycle]]
export const synchronizeCustomer = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  customerId: string,
): Effect.fn.Return<void, CustomerError> {
  const connection = yield* connectStripeCustomer(options);
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const admission = yield* admitSync(options, connection, customerId);
      if (admission.pending) {
        yield* restore(reconcileSync(options, connection, customerId, admission.pending));
        return yield* restore(synchronizeCustomer(options, customerId));
      }
      const action = admission.action;
      if (!action) return;
      const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig, {
        firstAttemptAt: action.firstAttemptAt,
      });
      const result = yield* Effect.result(
        Effect.tryPromise({
          try: () => {
            const params = customerSyncParameters(action, customerId);
            const settings = { ...stripeRequestOptions, idempotencyKey: action.requestId };
            return action.targetId
              ? stripe.customers.update(action.targetId, params, settings)
              : stripe.customers.create(params, settings);
          },
          catch: (cause) => ({ confirmedFailure: isValidationRejection(cause) }),
        }),
      );
      const verified =
        result._tag === "Success" && verifiesSync(result.success, action, customerId, connection);
      const confirmedFailure = result._tag === "Failure" && result.failure.confirmedFailure;
      // Sender proof is independent of verification and profile acceptance.
      yield* finishSync(
        options,
        customerId,
        action,
        verified ? "verifiedResult" : confirmedFailure ? "confirmedFailure" : "unresolved",
        verified && result._tag === "Success" ? result.success.id : null,
      );
      if (!verified) {
        return yield* confirmedFailure
          ? new CustomerError({
              code: "INVALID_INPUT",
              message: "Stripe rejected the Customer profile.",
            })
          : unknownOutcome("Stripe Customer synchronization is unconfirmed.");
      }
      if (result._tag === "Success")
        yield* acceptSync(options, customerId, action, result.success.id);
    }),
  );
});

const admitSync = Effect.fnUntraced(function* (
  { db, tables }: StripeCustomerOptions,
  connection: CustomerConnection,
  customerId: string,
) {
  return yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const customer = yield* requireCustomer(tx, tables, customerId, null);
      const association = yield* readAssociation(tx, tables, customerId);
      const previous = association?.action;
      if (
        previous &&
        (previous.kind === "expireCheckout" ||
          previous.kind === "cancelSchedule" ||
          previous.outcome !== "confirmedFailure" ||
          !previous.senderFinishedAt)
      )
        return { pending: previous } as const;
      const metadata = customer.metadata ?? {};
      const previousMetadata = association?.syncedMetadata ?? {};
      if (!isCustomerMetadata(metadata) || !isCustomerMetadata(previousMetadata))
        return yield* unknownOutcome("Customer metadata evidence is invalid.");
      if (Object.keys(metadata).some((key) => key.startsWith("synza_")))
        return yield* new CustomerError({
          code: "INVALID_INPUT",
          message: "Stripe metadata keys beginning with synza_ are reserved.",
        });
      if (
        Object.keys(metadata).some(
          (key) => key.length === 0 || key.includes("[") || key.includes("]"),
        )
      )
        return yield* new CustomerError({
          code: "INVALID_INPUT",
          message: "Stripe metadata keys cannot be empty or contain brackets.",
        });
      if (Object.keys(previousMetadata).some((key) => key.startsWith("synza_")))
        return yield* unknownOutcome("Stored Stripe metadata ownership is invalid.");
      const normalizedMetadata = effectiveMetadata(metadata);
      if (
        association?.stripeCustomerId &&
        association.profileSyncedAt &&
        customer.email === association.syncedEmail &&
        customer.name === association.syncedName &&
        !Object.values(metadata).some((value) => value === "") &&
        sameMetadata(normalizedMetadata, effectiveMetadata(previousMetadata))
      )
        return {};
      const now = yield* DateTime.nowAsDate;
      const action: RetainedCustomerAction = {
        requestId: crypto.randomUUID(),
        kind: association?.stripeCustomerId ? "syncCustomer" : "createCustomer",
        outcome: "unresolved",
        apiVersion: stripeRequestOptions.apiVersion,
        recipeVersion: 1,
        firstAttemptAt: now,
        senderFinishedAt: null,
        ...destinationFields(connection),
        targetId: association?.stripeCustomerId ?? null,
        resultId: null,
        email: customer.email,
        name: customer.name,
        metadata: normalizedMetadata,
        removedMetadataKeys: [
          ...new Set([
            ...Object.keys(previousMetadata).filter(
              (key) => !Object.hasOwn(normalizedMetadata, key),
            ),
            ...Object.keys(metadata).filter((key) => metadata[key] === ""),
          ]),
        ],
      };
      const changes = {
        ...pendingActionChanges(action),
        pendingActionKind: action.kind,
        pendingAccountId: action.accountId,
        pendingLivemode: action.livemode,
        pendingTargetId: action.targetId,
        pendingResultId: null,
        pendingSyncEmail: action.email,
        pendingSyncName: action.name,
        pendingSyncMetadata: action.metadata,
        pendingRemovedMetadataKeys: action.removedMetadataKeys,
        updatedAt: now,
      } satisfies Partial<AssociationInsert>;
      if (association) yield* tx.update(tables.synza_stripe_customer, association.id, changes);
      else
        yield* tx.insert(tables.synza_stripe_customer, { customerId, ...changes, recordedAt: now });
      return { action } as const;
    }),
  );
});

const finishSync = Effect.fnUntraced(function* (
  { db, tables }: StripeCustomerOptions,
  customerId: string,
  action: RetainedCustomerAction,
  outcome: RetainedCustomerAction["outcome"],
  resultId: string | null,
) {
  yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const association = yield* readAssociation(tx, tables, customerId);
      if (
        !association ||
        association.action?.requestId !== action.requestId ||
        association.action.kind === "expireCheckout" ||
        association.action.kind === "cancelSchedule"
      )
        return;
      const now = yield* DateTime.nowAsDate;
      yield* tx.update(tables.synza_stripe_customer, association.id, {
        pendingSenderFinishedAt: now,
        ...(association.action.outcome === "verifiedResult"
          ? {}
          : { pendingOutcome: outcome, pendingResultId: resultId }),
        updatedAt: now,
      });
    }),
  );
});

function isValidationRejection(cause: unknown) {
  return (
    Predicate.isObjectOrArray(cause) &&
    "type" in cause &&
    cause.type === "StripeInvalidRequestError" &&
    "statusCode" in cause &&
    cause.statusCode === 400 &&
    "code" in cause &&
    typeof cause.code === "string" &&
    cause.code.startsWith("parameter_")
  );
}

function verifiesSync(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
  action: RetainedCustomerAction,
  customerId: string,
  connection: CustomerConnection,
) {
  if (
    customer.deleted ||
    !customer.id ||
    customer.livemode !== connection.livemode ||
    (action.targetId !== null && action.targetId !== customer.id)
  )
    return false;
  const params = customerSyncParameters(action, customerId);
  return (
    (params.email === undefined || (customer.email ?? "") === params.email) &&
    (params.name === undefined || (customer.name ?? "") === params.name) &&
    !!customer.metadata &&
    Object.entries(params.metadata).every(([key, expected]) =>
      expected === ""
        ? !Object.hasOwn(customer.metadata, key)
        : customer.metadata[key] === expected,
    )
  );
}

const acceptSync = Effect.fnUntraced(function* (
  { db, tables }: StripeCustomerOptions,
  customerId: string,
  action: RetainedCustomerAction,
  stripeCustomerId: string,
) {
  yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const association = yield* readAssociation(tx, tables, customerId);
      if (
        !association ||
        (association.stripeCustomerId !== null && association.stripeCustomerId !== stripeCustomerId)
      )
        return yield* unknownOutcome("The original Stripe Customer association changed.");
      if (association.action?.requestId !== action.requestId) {
        if (association.stripeCustomerId === stripeCustomerId) return;
        return yield* unknownOutcome("The original Stripe synchronization action is missing.");
      }
      if (!association.action.senderFinishedAt)
        return yield* unknownOutcome("The original Stripe synchronization sender is active.");
      const owners = yield* tx.all(tables.synza_stripe_customer.where({ stripeCustomerId }));
      if (owners.some((owner) => owner.id !== association.id))
        return yield* unknownOutcome("The Stripe Customer already belongs to another Customer.");
      const now = yield* DateTime.nowAsDate;
      yield* tx.update(tables.synza_stripe_customer, association.id, {
        stripeCustomerId,
        syncedEmail: action.email || null,
        syncedName: action.name || null,
        syncedMetadata: action.metadata,
        profileSyncedAt: now,
        ...clearCustomerAction,
        updatedAt: now,
      });
    }),
  );
});

export const reconcileSync = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  connection: CustomerConnection,
  customerId: string,
  action: CustomerAction,
) {
  if (
    !action.senderFinishedAt ||
    !sameCustomerDestination(action, connection) ||
    (action.kind !== "createCustomer" && action.kind !== "syncCustomer") ||
    (action.outcome !== "unresolved" && action.outcome !== "verifiedResult")
  )
    return yield* unknownOutcome(
      "The original Stripe synchronization sender or destination is unconfirmed.",
    );
  let stripeCustomerId: string;
  if (action.outcome === "verifiedResult") {
    if (!action.resultId || (action.targetId !== null && action.targetId !== action.resultId))
      return yield* unknownOutcome("The retained Stripe Customer result is invalid.");
    stripeCustomerId = action.resultId;
  } else {
    const matches = yield* Effect.tryPromise({
      try: async () => {
        if (action.targetId)
          return [
            await connection.stripe.customers.retrieve(action.targetId, {}, stripeRequestOptions),
          ];
        const rows: Stripe.Customer[] = [];
        for await (const row of customerPages((starting_after) =>
          connection.stripe.customers.list({ limit: 100, starting_after }, stripeRequestOptions),
        )) {
          if (row.metadata?.synza_customer_id === customerId) rows.push(row);
          if (rows.length > 1) break;
        }
        return rows;
      },
      catch: () => unknownOutcome("The original Stripe Customer result could not be read."),
    });
    const observed = matches[0];
    if (
      matches.length !== 1 ||
      !observed ||
      !verifiesSync(observed, action, customerId, connection)
    )
      return yield* unknownOutcome("The original Stripe Customer result is unconfirmed.");
    stripeCustomerId = observed.id;
  }
  yield* acceptSync(options, customerId, action, stripeCustomerId);
});
