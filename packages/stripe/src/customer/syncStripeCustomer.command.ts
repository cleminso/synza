import { DateTime, Effect, Option, Predicate } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";

import { CustomerError, isCustomerMetadata } from "synza/customer";

import { makeStripeClient } from "#internal/stripeClient.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";

import {
  clearCustomerCreation,
  connectStripeCustomer,
  customerPages,
  customerTransaction,
  readAssociation,
  requireCustomer,
  unknownOutcome,
  type AssociationInsert,
  type CustomerCreation,
  type CustomerConnection,
  type StripeCustomerOptions,
} from "./customer.storage.ts";

type CustomerSyncSnapshot = {
  readonly email: string | null;
  readonly name: string | null;
  readonly metadata: Readonly<Record<string, string>>;
  readonly removedMetadataKeys: readonly string[];
};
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
      let admission = yield* admitSync(options, connection, customerId);
      if (admission.pending) {
        yield* restore(
          reconcileCustomerCreation(options, connection, customerId, admission.pending),
        );
        admission = yield* admitSync(options, connection, customerId);
        if (admission.pending)
          return yield* unknownOutcome("Stripe Customer creation is still pending.");
      }
      const { creation, targetId, requestId, snapshot, firstAttemptAt } = admission;
      const params = customerSyncParameters(snapshot, customerId, requestId, targetId !== null);
      const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig, {
        firstAttemptAt,
      });
      const settings = { ...stripeRequestOptions, idempotencyKey: requestId };
      const send = Effect.tryPromise({
        try: () =>
          targetId
            ? stripe.customers.update(targetId, params, settings)
            : stripe.customers.create(params, settings),
        catch: (cause) => ({ confirmedFailure: isValidationRejection(cause) }),
      });
      const result = yield* Effect.result(creation ? send : restore(send));
      // UPDATE confirms acceptance of this request, not lasting remote profile equality.
      if (!creation) {
        if (
          result._tag === "Success" &&
          !result.success.deleted &&
          result.success.id === targetId &&
          result.success.livemode === connection.livemode
        )
          return;
        return yield* result._tag === "Failure" && result.failure.confirmedFailure
          ? new CustomerError({
              code: "INVALID_INPUT",
              message: "Stripe rejected the Customer profile.",
            })
          : unknownOutcome("Stripe Customer synchronization is unconfirmed.");
      }
      const createdId =
        result._tag === "Success" &&
        !result.success.deleted &&
        !!result.success.id &&
        result.success.livemode === connection.livemode &&
        result.success.metadata?.synza_customer_id === customerId &&
        result.success.metadata?.synza_customer_request_id === creation.requestId
          ? result.success.id
          : null;
      const confirmedFailure = result._tag === "Failure" && result.failure.confirmedFailure;
      if (createdId) {
        const accepted = yield* Effect.result(
          acceptCreation(options, customerId, creation, createdId, true),
        );
        if (accepted._tag === "Failure") {
          yield* finishCreation(options, customerId, creation, false);
          return yield* accepted.failure;
        }
        return;
      }
      yield* finishCreation(options, customerId, creation, confirmedFailure);
      return yield* confirmedFailure
        ? new CustomerError({
            code: "INVALID_INPUT",
            message: "Stripe rejected the Customer profile.",
          })
        : unknownOutcome("Stripe Customer synchronization is unconfirmed.");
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
      const previous = association?.creation;
      if (previous) return { pending: previous } as const;
      const metadata = customer.metadata ?? {};
      const ownedMetadataKeys = association?.ownedMetadataKeys ?? [];
      if (!isCustomerMetadata(metadata))
        return yield* unknownOutcome("Customer metadata evidence is invalid.");
      if (Object.keys(metadata).some((key) => key.startsWith("synza_")))
        return yield* new CustomerError({
          code: "INVALID_INPUT",
          message: "Stripe metadata keys beginning with synza_ are reserved.",
        });
      // Invalid keys must not poison lifetime ownership before Stripe rejects the request.
      if (
        Object.keys(metadata).some(
          (key) => !key || Array.from(key).length > 40 || key.includes("[") || key.includes("]"),
        )
      )
        return yield* new CustomerError({
          code: "INVALID_INPUT",
          message: "Stripe metadata keys require 1–40 characters and cannot contain brackets.",
        });
      if (
        ownedMetadataKeys.some(
          (key) =>
            !key ||
            Array.from(key).length > 40 ||
            key.startsWith("synza_") ||
            key.includes("[") ||
            key.includes("]"),
        )
      )
        return yield* unknownOutcome("Stored Stripe metadata ownership is invalid.");
      if (association && !sameCustomerDestination(association, connection))
        return yield* unknownOutcome("The original Stripe Customer destination changed.");
      const now = yield* DateTime.nowAsDate;
      if (association?.stripeCustomerId)
        yield* checkCustomerOwner(tx, tables, association, association.stripeCustomerId);
      const requestId = crypto.randomUUID();
      const targetId = association?.stripeCustomerId ?? null;
      const creation: CustomerCreation | undefined = targetId
        ? undefined
        : {
            requestId,
            senderStopped: false,
            accountId: connection.accountId,
            livemode: connection.livemode,
            targetId: null,
          };
      const snapshot: CustomerSyncSnapshot = {
        email: customer.email,
        name: customer.name,
        metadata: { ...metadata },
        removedMetadataKeys: ownedMetadataKeys.filter((key) => !Object.hasOwn(metadata, key)),
      };
      const changes = {
        ...(creation ? { pendingRequestId: requestId, pendingSenderStopped: false } : {}),
        accountId: connection.accountId,
        livemode: connection.livemode,
        // Unknown writes may introduce keys. Admit ownership before any provider send.
        ownedMetadataKeys: [...new Set([...ownedMetadataKeys, ...Object.keys(metadata)])],
      } satisfies Partial<AssociationInsert>;
      if (association) yield* tx.update(tables.synza_stripe_customer, association.id, changes);
      else yield* tx.insert(tables.synza_stripe_customer, { customerId, ...changes });
      return { creation, targetId, requestId, snapshot, firstAttemptAt: now } as const;
    }),
  );
});

const finishCreation = Effect.fnUntraced(function* (
  { db, tables }: StripeCustomerOptions,
  customerId: string,
  creation: CustomerCreation,
  confirmedFailure: boolean,
) {
  yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const association = yield* readAssociation(tx, tables, customerId);
      if (
        !association ||
        association.creation?.requestId !== creation.requestId ||
        !sameCustomerDestination(association, creation)
      )
        return;
      yield* tx.update(
        tables.synza_stripe_customer,
        association.id,
        confirmedFailure ? clearCustomerCreation : { pendingSenderStopped: true },
      );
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
  snapshot: CustomerSyncSnapshot,
  customerId: string,
  requestId: string,
  isUpdate: boolean,
) {
  return {
    ...(isUpdate || snapshot.email !== null ? { email: snapshot.email ?? "" } : {}),
    ...(isUpdate || snapshot.name !== null ? { name: snapshot.name ?? "" } : {}),
    metadata: {
      ...Object.fromEntries(snapshot.removedMetadataKeys.map((key) => [key, ""])),
      ...snapshot.metadata,
      synza_customer_id: customerId,
      synza_customer_request_id: requestId,
    },
  };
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

const acceptCreation = Effect.fnUntraced(function* (
  { db, tables }: StripeCustomerOptions,
  customerId: string,
  creation: CustomerCreation,
  stripeCustomerId: string,
  senderCompleted = false,
) {
  return yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const association = yield* readAssociation(tx, tables, customerId);
      if (!association) {
        const customer = yield* tx.one(tables.synza_customers.where({ id: customerId }));
        // A known response cannot recreate an association removed with its Customer.
        if (senderCompleted && Option.isNone(customer)) return;
        return yield* unknownOutcome("The original Stripe Customer creation is missing.");
      }
      if (!sameCustomerDestination(association, creation))
        return yield* unknownOutcome("The original Stripe Customer destination changed.");
      yield* checkCustomerOwner(tx, tables, association, stripeCustomerId);
      if (association.creation?.requestId !== creation.requestId) {
        // Compatible completion cannot recreate an association or undo removal.
        if (association.stripeCustomerId === stripeCustomerId) return;
        return yield* unknownOutcome("The original Stripe Customer creation is missing.");
      }
      if (!senderCompleted && !association.creation.senderStopped)
        return yield* unknownOutcome("The original Stripe Customer creation sender is active.");
      // Keep lifetime metadata ownership, including keys sent by concurrent updates.
      yield* tx.update(tables.synza_stripe_customer, association.id, {
        stripeCustomerId,
        ...clearCustomerCreation,
      });
    }),
  );
});

// Recovery binds identity only. Removal must never send a replacement profile.
export const reconcileCustomerCreation = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  connection: CustomerConnection,
  customerId: string,
  creation: CustomerCreation,
) {
  if (!creation.senderStopped || !sameCustomerDestination(creation, connection))
    return yield* unknownOutcome(
      "The original Stripe synchronization sender or destination is unconfirmed.",
    );
  let stripeCustomerId = creation.targetId;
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
            row.metadata?.synza_customer_request_id === creation.requestId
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
  yield* acceptCreation(options, customerId, creation, stripeCustomerId);
});
