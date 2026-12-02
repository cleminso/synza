import { DateTime, Effect, Equivalence, Predicate } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { CustomerError, isCustomerMetadata } from "synza/customer";

import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";

import {
  clearCustomerAction,
  connectStripeCustomer,
  customerPages,
  customerTransaction,
  readAssociation,
  requireCustomer,
  unknownOutcome,
  type AssociationInsert,
  type CustomerAction,
  type CustomerConnection,
  type StripeCustomerOptions,
} from "./customer.storage.ts";

type CustomerSyncSnapshot = {
  readonly email: string | null;
  readonly name: string | null;
  readonly metadata: Readonly<Record<string, string>>;
  readonly removedMetadataKeys: readonly string[];
};
const sameMetadata = Equivalence.Record(Equivalence.String);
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
      const { action, snapshot, firstAttemptAt } = admission;
      const params = customerSyncParameters(action, snapshot, customerId);
      const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig, {
        firstAttemptAt,
      });
      const settings = { ...stripeRequestOptions, idempotencyKey: action.requestId };
      const result = yield* Effect.result(
        Effect.tryPromise({
          try: () =>
            action.phase === "syncCustomer" && action.targetId
              ? stripe.customers.update(action.targetId, params, settings)
              : stripe.customers.create(params, settings),
          catch: (cause) => ({ confirmedFailure: isValidationRejection(cause) }),
        }),
      );
      const verified =
        result._tag === "Success" && verifiesSync(result.success, action, params, connection);
      const createdId =
        action.phase === "createCustomer" &&
        result._tag === "Success" &&
        !result.success.deleted &&
        !!result.success.id &&
        result.success.livemode === connection.livemode &&
        result.success.metadata?.synza_customer_id === customerId &&
        result.success.metadata?.synza_customer_request_id === action.requestId
          ? result.success.id
          : null;
      const confirmedFailure = result._tag === "Failure" && result.failure.confirmedFailure;
      yield* finishSync(options, customerId, action, createdId, confirmedFailure);
      if (createdId && !verified) {
        yield* acceptSync(options, customerId, action, createdId);
        return yield* restore(synchronizeCustomer(options, customerId));
      }
      if (!verified) {
        return yield* confirmedFailure
          ? new CustomerError({
              code: "INVALID_INPUT",
              message: "Stripe rejected the Customer profile.",
            })
          : unknownOutcome("Stripe Customer synchronization is unconfirmed.");
      }
      if (result._tag === "Success") {
        const changed = yield* acceptSync(options, customerId, action, result.success.id, snapshot);
        if (changed) yield* restore(synchronizeCustomer(options, customerId));
      }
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
      if (previous && (previous.phase !== "syncCustomer" || !previous.senderStopped))
        return { pending: previous } as const;
      const metadata = customer.metadata ?? {};
      const ownedMetadataKeys = association?.ownedMetadataKeys ?? [];
      if (!isCustomerMetadata(metadata))
        return yield* unknownOutcome("Customer metadata evidence is invalid.");
      if (Object.keys(metadata).some((key) => key.startsWith("synza_")))
        return yield* new CustomerError({
          code: "INVALID_INPUT",
          message: "Stripe metadata keys beginning with synza_ are reserved.",
        });
      if (Object.keys(metadata).some((key) => !key || key.includes("[") || key.includes("]")))
        return yield* new CustomerError({
          code: "INVALID_INPUT",
          message: "Stripe metadata keys cannot be empty or contain brackets.",
        });
      if (
        ownedMetadataKeys.some(
          (key) => !key || key.startsWith("synza_") || key.includes("[") || key.includes("]"),
        )
      )
        return yield* unknownOutcome("Stored Stripe metadata ownership is invalid.");
      if (previous && !sameCustomerDestination(previous, connection))
        return yield* unknownOutcome("The original Stripe Customer destination changed.");
      const now = yield* DateTime.nowAsDate;
      const action: CustomerAction = {
        requestId: crypto.randomUUID(),
        phase: association?.stripeCustomerId ? "syncCustomer" : "createCustomer",
        senderStopped: false,
        accountId: connection.accountId,
        livemode: connection.livemode,
        targetId: association?.stripeCustomerId ?? null,
      };
      const snapshot: CustomerSyncSnapshot = {
        email: customer.email,
        name: customer.name,
        metadata,
        removedMetadataKeys: ownedMetadataKeys.filter((key) => !Object.hasOwn(metadata, key)),
      };
      const changes = {
        ...clearCustomerAction,
        pendingRequestId: action.requestId,
        pendingPhase: action.phase,
        pendingSenderStopped: false,
        pendingAccountId: action.accountId,
        pendingLivemode: action.livemode,
        // Unknown writes may introduce keys. Admit ownership before any provider send.
        ownedMetadataKeys: [...new Set([...ownedMetadataKeys, ...Object.keys(metadata)])],
        updatedAt: now,
      } satisfies Partial<AssociationInsert>;
      if (association) yield* tx.update(tables.synza_stripe_customer, association.id, changes);
      else
        yield* tx.insert(tables.synza_stripe_customer, { customerId, ...changes, recordedAt: now });
      return { action, snapshot, firstAttemptAt: now } as const;
    }),
  );
});

const finishSync = Effect.fnUntraced(function* (
  { db, tables }: StripeCustomerOptions,
  customerId: string,
  action: CustomerAction,
  createdId: string | null,
  confirmedFailure: boolean,
) {
  yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const association = yield* readAssociation(tx, tables, customerId);
      if (association?.action?.requestId !== action.requestId) return;
      if (createdId) yield* checkCustomerOwner(tx, tables, association, createdId);
      // Binding and stop completion are atomic. A bound active create remains a create.
      yield* tx.update(tables.synza_stripe_customer, association.id, {
        ...(createdId ? { stripeCustomerId: createdId } : {}),
        ...(action.phase === "createCustomer" && confirmedFailure
          ? clearCustomerAction
          : { pendingSenderStopped: true }),
        updatedAt: yield* DateTime.nowAsDate,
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

function customerSyncParameters(
  action: CustomerAction,
  snapshot: CustomerSyncSnapshot,
  customerId: string,
) {
  return {
    ...(action.phase === "syncCustomer" || snapshot.email !== null
      ? { email: snapshot.email ?? "" }
      : {}),
    ...(action.phase === "syncCustomer" || snapshot.name !== null
      ? { name: snapshot.name ?? "" }
      : {}),
    metadata: {
      ...Object.fromEntries(snapshot.removedMetadataKeys.map((key) => [key, ""])),
      ...snapshot.metadata,
      synza_customer_id: customerId,
      synza_customer_request_id: action.requestId,
    },
  };
}

function verifiesSync(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
  action: CustomerAction,
  params: ReturnType<typeof customerSyncParameters>,
  connection: CustomerConnection,
) {
  if (
    customer.deleted ||
    !customer.id ||
    customer.livemode !== connection.livemode ||
    (action.phase === "syncCustomer" && action.targetId !== customer.id)
  )
    return false;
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

const checkCustomerOwner = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: StripeCustomerOptions["tables"],
  association: NonNullable<Effect.Success<ReturnType<typeof readAssociation>>>,
  stripeCustomerId: string,
) {
  if (association.stripeCustomerId !== null && association.stripeCustomerId !== stripeCustomerId)
    return yield* unknownOutcome("The original Stripe Customer association changed.");
  const owners = yield* tx.all(tables.synza_stripe_customer.where({ stripeCustomerId }));
  if (owners.some((owner) => owner.id !== association.id))
    return yield* unknownOutcome("The Stripe Customer already belongs to another Customer.");
});

const acceptSync = Effect.fnUntraced(function* (
  { db, tables }: StripeCustomerOptions,
  customerId: string,
  action: CustomerAction,
  stripeCustomerId: string,
  snapshot?: CustomerSyncSnapshot,
) {
  return yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const association = yield* readAssociation(tx, tables, customerId);
      if (!association)
        return yield* unknownOutcome("The original Stripe synchronization action is missing.");
      if (association.action?.requestId !== action.requestId) {
        // A successor owns its admitted key union, even if this older write succeeded.
        if (association.stripeCustomerId === stripeCustomerId) return false;
        return yield* unknownOutcome("The original Stripe synchronization action is missing.");
      }
      if (!association.action.senderStopped)
        return yield* unknownOutcome("The original Stripe synchronization sender is active.");
      yield* checkCustomerOwner(tx, tables, association, stripeCustomerId);
      yield* tx.update(tables.synza_stripe_customer, association.id, {
        stripeCustomerId,
        ...(snapshot ? { ownedMetadataKeys: Object.keys(snapshot.metadata) } : {}),
        ...clearCustomerAction,
        updatedAt: yield* DateTime.nowAsDate,
      });
      if (!snapshot) return false;
      const customer = yield* requireCustomer(tx, tables, customerId, null);
      const currentMetadata = customer.metadata ?? {};
      if (!isCustomerMetadata(currentMetadata))
        return yield* unknownOutcome("Customer metadata evidence is invalid.");
      return (
        customer.email !== snapshot.email ||
        customer.name !== snapshot.name ||
        !sameMetadata(currentMetadata, snapshot.metadata)
      );
    }),
  );
});

// Recovery binds identity only. Removal must never send a replacement profile.
export const reconcileSync = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  connection: CustomerConnection,
  customerId: string,
  action: CustomerAction,
) {
  if (
    !action.senderStopped ||
    !sameCustomerDestination(action, connection) ||
    (action.phase !== "createCustomer" && action.phase !== "syncCustomer")
  )
    return yield* unknownOutcome(
      "The original Stripe synchronization sender or destination is unconfirmed.",
    );
  let stripeCustomerId = action.targetId;
  if (!stripeCustomerId) {
    const matches = yield* Effect.tryPromise({
      try: async () => {
        const rows: Stripe.Customer[] = [];
        for await (const row of customerPages((starting_after) =>
          connection.stripe.customers.list({ limit: 100, starting_after }, stripeRequestOptions),
        )) {
          if (
            !row.deleted &&
            row.livemode === connection.livemode &&
            row.metadata?.synza_customer_id === customerId &&
            row.metadata?.synza_customer_request_id === action.requestId
          )
            rows.push(row);
          if (rows.length > 1) break;
        }
        return rows;
      },
      catch: () => unknownOutcome("The original Stripe Customer result could not be read."),
    });
    if (matches.length !== 1)
      return yield* unknownOutcome("The original Stripe Customer result is unconfirmed.");
    stripeCustomerId = matches[0]!.id;
  }
  yield* acceptSync(options, customerId, action, stripeCustomerId);
});
