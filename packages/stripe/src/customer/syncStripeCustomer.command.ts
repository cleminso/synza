import { DateTime, Effect, Equivalence, Predicate } from "effect";
import type Stripe from "stripe";
import { CustomerError, isCustomerMetadata } from "synza/effect";
import type { RequestStep } from "../jazz/stripe.payloads.ts";
import { makeStripeClient } from "../internal/stripeClient.ts";
import { stripeRequestOptions } from "../internal/stripeRequest.ts";
import {
  connectStripeCustomer,
  customerPages,
  customerTransaction,
  readAssociation,
  requireCustomer,
  sameDestination,
  unknownOutcome,
  type AssociationInsert,
  type CustomerConnection,
  type StripeCustomerOptions,
} from "./customer.storage.ts";

const customerReference = "synza_customer_id";
const requestReference = "synza_customer_request_id";
const createRoute = "/v1/customers";

const sameMetadata = Equivalence.Record(Equivalence.String);

export const synchronizeCustomer = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  customerId: string,
): Effect.fn.Return<void, CustomerError> {
  const connection = yield* connectStripeCustomer(options);
  // @lat: [[stripeExecution#Customer removal coordination]]
  // Once admitted, finish the sender before honoring cooperative interruption.
  // This does not establish sender completion after a process crash.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const admission = yield* admitSync(options, connection, customerId);
      if (admission.pending) {
        yield* restore(reconcileSync(options, connection, customerId, admission.pending));
        // Another host upsert may have changed the accepted profile while this request was pending.
        return yield* restore(synchronizeCustomer(options, customerId));
      }
      if (!admission.request) return;

      const { request } = admission;
      const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig, request);
      const result = yield* Effect.result(
        Effect.tryPromise({
          try: () => {
            const params = request.parameters;
            const settings = { ...stripeRequestOptions, idempotencyKey: request.idempotencyKey };
            return request.targetResourceId
              ? stripe.customers.update(request.targetResourceId, params, settings)
              : stripe.customers.create(params, settings);
          },
          catch: (cause) => ({ confirmedFailure: isValidationRejection(cause) }),
        }),
      );
      if (result._tag === "Failure" || !verifiesSync(result.success, request, connection)) {
        const confirmedFailure = result._tag === "Failure" && result.failure.confirmedFailure;
        yield* recordFinishedSender(options, customerId, request, {
          outcome: confirmedFailure ? "confirmedFailure" : "unresolved",
        });
        return yield* confirmedFailure
          ? new CustomerError({
              code: "INVALID_INPUT",
              message: "Stripe rejected the Customer profile.",
            })
          : unknownOutcome("Stripe Customer synchronization is unconfirmed.");
      }
      yield* acceptSync(options, customerId, request, result.success.id);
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
      // @lat: [[storage#Customer removal acceptance]]
      // Removal and this new request cannot both pass the active-Customer read.
      const customer = yield* requireCustomer(tx, tables, customerId, null);
      const association = yield* readAssociation(tx, tables, customerId);
      const current = association?.retainedRequests ?? [];
      if (association?.removalCleanup) {
        return yield* unknownOutcome("Stripe Customer cleanup has started.");
      }
      if (current.length > 1) {
        return yield* unknownOutcome(
          "Customer has multiple retained Stripe synchronization requests.",
        );
      }
      if (current[0] && current[0].outcome !== "confirmedFailure") {
        return { pending: current[0] } as const;
      }
      const metadata = customer.metadata ?? {};
      const previousMetadata = association?.syncedMetadata ?? {};
      if (!isCustomerMetadata(metadata) || !isCustomerMetadata(previousMetadata)) {
        return yield* unknownOutcome("Customer metadata evidence is invalid.");
      }
      if (Object.keys(metadata).some((key) => key.startsWith("synza_"))) {
        return yield* new CustomerError({
          code: "INVALID_INPUT",
          message: "Stripe metadata keys beginning with synza_ are reserved.",
        });
      }
      if (
        Object.keys(metadata).some(
          (key) => key.length === 0 || key.includes("[") || key.includes("]"),
        )
      ) {
        return yield* new CustomerError({
          code: "INVALID_INPUT",
          message: "Stripe metadata keys cannot be empty or contain brackets.",
        });
      }
      if (Object.keys(previousMetadata).some((key) => key.startsWith("synza_"))) {
        return yield* unknownOutcome("Stored Stripe metadata ownership is invalid.");
      }
      const email = customer.email;
      const name = customer.name;
      const target = association?.stripeCustomerId;
      if (
        target &&
        association?.profileSyncedAt &&
        email === association.syncedEmail &&
        name === association.syncedName &&
        sameMetadata(metadata, previousMetadata)
      )
        return {};

      const now = yield* DateTime.nowAsDate;
      const requestId = crypto.randomUUID();
      const removedKeys = Object.keys(previousMetadata).filter(
        (key) => !Object.hasOwn(metadata, key),
      );
      const request = {
        requestId,
        outcome: "unresolved",
        ...destinationFields(connection),
        method: "POST",
        route: target ? `${createRoute}/${target}` : createRoute,
        ...(target ? { targetResourceId: target } : {}),
        idempotencyKey: requestId,
        apiVersion: stripeRequestOptions.apiVersion,
        firstAttemptAt: now.toISOString(),
        ownedEmptyMetadataKeys: Object.keys(metadata).filter((key) => metadata[key] === ""),
        parameters: {
          ...(target || email !== null ? { email: email ?? "" } : {}),
          ...(target || name !== null ? { name: name ?? "" } : {}),
          metadata: {
            ...Object.fromEntries(removedKeys.map((key) => [key, ""])),
            ...metadata,
            [customerReference]: customerId,
            [requestReference]: requestId,
          },
        },
      } satisfies RequestStep;
      const changes = {
        retainedRequests: [request],
        updatedAt: now,
      } satisfies Partial<AssociationInsert>;
      if (association) yield* tx.update(tables.synza_stripe_customer, association.id, changes);
      else
        yield* tx.insert(tables.synza_stripe_customer, {
          customerId,
          ...changes,
          recordedAt: now,
        } satisfies AssociationInsert);
      return { request } as const;
    }),
  );
});

const recordFinishedSender = Effect.fnUntraced(function* (
  { db, tables }: StripeCustomerOptions,
  customerId: string,
  request: RequestStep,
  conclusion: Pick<RequestStep, "outcome" | "observedResourceId">,
) {
  yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const association = yield* readAssociation(tx, tables, customerId);
      // Do not rewrite an already accepted checkpoint or another request.
      const current = association?.retainedRequests[0];
      if (!association || current?.requestId !== request.requestId) return;
      const now = yield* DateTime.nowAsDate;
      yield* tx.update(tables.synza_stripe_customer, association.id, {
        retainedRequests: [
          {
            ...current,
            senderFinishedAt: now.toISOString(),
            ...(current.outcome === "verifiedResult"
              ? {}
              : {
                  ...conclusion,
                  ...(conclusion.outcome === "unresolved"
                    ? {}
                    : { outcomeObservedAt: now.toISOString() }),
                }),
          },
        ],
        updatedAt: now,
      } satisfies Partial<AssociationInsert>);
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

export function destinationFields(connection: CustomerConnection) {
  return { accountId: connection.accountId, livemode: connection.livemode };
}

function verifiesSync(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
  request: RequestStep,
  connection: CustomerConnection,
) {
  if (
    customer.deleted ||
    !customer.id ||
    customer.livemode !== connection.livemode ||
    (request.targetResourceId !== undefined && request.targetResourceId !== customer.id)
  )
    return false;
  const params = request.parameters;
  if (!params || !isCustomerMetadata(params.metadata)) return false;
  return (
    (params.email === undefined || (customer.email ?? "") === params.email) &&
    (params.name === undefined || (customer.name ?? "") === params.name) &&
    !!customer.metadata &&
    Object.entries(params.metadata).every(([key, expected]) =>
      expected === ""
        ? !Object.hasOwn(customer.metadata, key)
        : Object.hasOwn(customer.metadata, key) && customer.metadata[key] === expected,
    )
  );
}

const acceptSync = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  customerId: string,
  request: RequestStep,
  stripeCustomerId: string,
) {
  const { db, tables } = options;
  yield* customerTransaction(db, (tx) =>
    Effect.gen(function* () {
      const association = yield* readAssociation(tx, tables, customerId);
      if (
        !association ||
        (association.stripeCustomerId !== null && association.stripeCustomerId !== stripeCustomerId)
      ) {
        return yield* unknownOutcome("The original Stripe Customer association changed.");
      }
      if (association.retainedRequests[0]?.requestId !== request.requestId) {
        // Another reconciliation can establish the same association without owning subsequent requests.
        if (association.stripeCustomerId === stripeCustomerId) return;
        return yield* unknownOutcome("The original Stripe synchronization request is missing.");
      }
      const owners = yield* tx.all(tables.synza_stripe_customer.where({ stripeCustomerId }));
      if (owners.some((owner) => owner.id !== association.id)) {
        return yield* unknownOutcome("The Stripe Customer already belongs to another Customer.");
      }
      const params = request.parameters;
      if (!params || !isCustomerMetadata(params.metadata)) {
        return yield* unknownOutcome("The original Stripe Customer request is invalid.");
      }
      // Removed keys and empty owned values have the same wire representation. Recover ownership
      // from the frozen host map, not the provider response or the newest accepted local profile.
      const now = yield* DateTime.nowAsDate;
      yield* tx.update(tables.synza_stripe_customer, association.id, {
        stripeCustomerId,
        syncedEmail: typeof params.email === "string" && params.email !== "" ? params.email : null,
        syncedName: typeof params.name === "string" && params.name !== "" ? params.name : null,
        syncedMetadata: Object.fromEntries(
          Object.entries(params.metadata).filter(
            ([key, value]) =>
              !key.startsWith("synza_") &&
              (value !== "" || request.ownedEmptyMetadataKeys?.includes(key)),
          ),
        ),
        profileSyncedAt: now,
        retainedRequests: [],
        updatedAt: now,
      } satisfies Partial<AssociationInsert>);
    }),
  ).pipe(
    // Both SDK completion and reconciliation must retain a verified result if checkpointing fails.
    Effect.tapError(() =>
      Effect.ignore(
        recordFinishedSender(options, customerId, request, {
          outcome: "verifiedResult",
          observedResourceId: stripeCustomerId,
        }),
      ),
    ),
  );
});

export const reconcileSync = Effect.fnUntraced(function* (
  options: StripeCustomerOptions,
  connection: CustomerConnection,
  customerId: string,
  request: RequestStep,
) {
  if (
    !request.senderFinishedAt ||
    !sameDestination(request, connection) ||
    (request.outcome !== "unresolved" && request.outcome !== "verifiedResult") ||
    request.method !== "POST" ||
    request.idempotencyKey !== request.requestId ||
    request.apiVersion !== stripeRequestOptions.apiVersion ||
    request.route !==
      (request.targetResourceId ? `${createRoute}/${request.targetResourceId}` : createRoute)
  ) {
    return yield* unknownOutcome(
      "The original Stripe synchronization sender or destination is unconfirmed.",
    );
  }
  const params = request.parameters;
  if (
    !params ||
    !isCustomerMetadata(params.metadata) ||
    params.metadata[customerReference] !== customerId ||
    params.metadata[requestReference] !== request.requestId ||
    (params.email !== undefined && typeof params.email !== "string") ||
    (params.name !== undefined && typeof params.name !== "string")
  ) {
    return yield* unknownOutcome("The original Stripe Customer request is invalid.");
  }
  let stripeCustomerId: string;
  if (request.outcome === "verifiedResult") {
    // @lat: [[stripeExecution#Completion and recovery]]
    // Retained verification proves the original result, not the current remote profile.
    if (
      !request.observedResourceId ||
      !request.outcomeObservedAt ||
      (request.targetResourceId !== undefined &&
        request.targetResourceId !== request.observedResourceId)
    ) {
      return yield* unknownOutcome("The retained Stripe Customer result is invalid.");
    }
    stripeCustomerId = request.observedResourceId;
  } else {
    const matches = yield* Effect.tryPromise({
      try: async () => {
        if (request.targetResourceId) {
          return [
            await connection.stripe.customers.retrieve(
              request.targetResourceId,
              {},
              stripeRequestOptions,
            ),
          ];
        }
        // Use a complete list, not Stripe Search: Search can lag a successful creation.
        const rows: Stripe.Customer[] = [];
        for await (const row of customerPages((starting_after) =>
          connection.stripe.customers.list({ limit: 100, starting_after }, stripeRequestOptions),
        )) {
          if (row.metadata?.[customerReference] === customerId) rows.push(row);
          if (rows.length > 1) break;
        }
        return rows;
      },
      catch: () => unknownOutcome("The original Stripe Customer result could not be read."),
    });
    const observed = matches[0];
    if (matches.length !== 1 || !observed || !verifiesSync(observed, request, connection)) {
      return yield* unknownOutcome("The original Stripe Customer result is unconfirmed.");
    }
    stripeCustomerId = observed.id;
  }
  yield* acceptSync(options, customerId, request, stripeCustomerId);
});
