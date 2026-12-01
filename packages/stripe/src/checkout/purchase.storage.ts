import { Effect, Option, Schema, Struct } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { stripeApiVersion } from "#internal/stripeRequest.ts";
import {
  RetainedRequestsReadSchema,
  RequestStepSchema,
  type RequestStep,
} from "#jazz/stripe.payloads.ts";
import {
  checkOperationCorrelation,
  compactAcceptedRequests,
} from "#subscription/acceptedRequestEvidence.ts";
import type { PurchaseOperation, PurchaseTables } from "#subscription/purchase.storage.ts";
import type {
  PurchaseExecutionConfig,
  PurchaseExecutionTables,
} from "#subscription/purchaseExecution.model.ts";

export type CheckoutTables = PurchaseExecutionTables;
export type CheckoutOptions = PurchaseExecutionConfig & {
  readonly tables: CheckoutTables;
};
export type CheckoutReadTables = Pick<
  PurchaseTables,
  "synza_customers" | "synza_products" | "synza_subscriptions" | "synza_stripe_subscription"
>;
export type CheckoutRecoveryOptions = PurchaseExecutionConfig & {
  readonly tables: CheckoutReadTables;
};

export const checkoutRoute = "/v1/checkout/sessions";
export const operationMetadataKey = "synza_operation_id";
export const versionMetadataKey = "synza_plan_version_id";
export const requestMetadataKey = "synza_request_id";
export const productMetadataKey = "synza_product_id";

export const checkoutError = (message: string) =>
  new SynzaError({ code: "OUTCOME_UNKNOWN", message });
export const uncertainCheckout = (message: string) => Effect.fail(checkoutError(message));

export const sameCheckoutRequest = Schema.toEquivalence(
  RequestStepSchema.mapFields(
    Struct.pick([
      "requestId",
      "accountId",
      "livemode",
      "method",
      "route",
      "apiVersion",
      "firstAttemptAt",
      "parameters",
      "ownedEmptyMetadataKeys",
    ]),
  ),
);

// @lat: [[stripeExecution#Customer removal coordination]]
// Request acceptance precedes provider work. No request or target resource can remain
// when removal classifies a Checkout purchase as never sent.
export function isUnsentCheckout(operation: PurchaseOperation) {
  return (
    operation.outcome === "unresolved" &&
    operation.requestedTransition === "selectPlan" &&
    operation.checkoutSessionId === null &&
    operation.subscriptionId === null &&
    operation.subscriptionScheduleId === null &&
    operation.resultAssignmentId === null &&
    (operation.retainedRequests === null ||
      (Array.isArray(operation.retainedRequests) && operation.retainedRequests.length === 0))
  );
}

export function checkoutTransaction<A, E>(
  options: Pick<CheckoutOptions, "db">,
  body: (tx: JazzTransaction) => Effect.Effect<A, E>,
) {
  return billingTransaction(options.db, body).pipe(Effect.mapError(billingOperationError));
}

// @lat: [[stripeExecution#Customer removal coordination]]
// Ownership survives invalid commercial terms. Removal must not re-admit a
// purchase merely to identify and close its original provider resources.
export const readCheckoutOwnership = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CheckoutReadTables,
  operationId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_subscription.where({ id: operationId }));
  const operation = rows[0];
  if (rows.length !== 1 || !operation) {
    return yield* uncertainCheckout("The original purchase operation is unavailable.");
  }
  const customers = yield* tx.all(tables.synza_customers.where({ id: operation.customerId }));
  const customer = customers[0];
  if (customers.length !== 1 || !customer || operation.requestedTransition !== "selectPlan")
    return yield* uncertainCheckout("The original purchase linkage is invalid.");
  const requests =
    operation.retainedRequests === null
      ? []
      : yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
          operation.retainedRequests,
        ).pipe(Effect.mapError(() => checkoutError("Checkout request evidence is invalid.")));
  const checkoutRequests = requests.filter((request) => request.route === checkoutRoute);
  yield* checkOperationCorrelation(operation, requests);
  if (checkoutRequests.length > 1)
    return yield* uncertainCheckout("The purchase has conflicting Checkout requests.");
  return { operation, customer, requests, request: checkoutRequests[0] };
});

export const readCheckoutPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CheckoutReadTables,
  operationId: string,
) {
  const ownership = yield* readCheckoutOwnership(tx, tables, operationId);
  const { operation } = ownership;
  const versions = yield* tx.all(tables.synza_products);
  const target = versions.find((row) => row.id === operation.planVersionId);
  if (!target) {
    return yield* uncertainCheckout("The original purchase linkage is invalid.");
  }
  if (
    target.amountMinor === null ||
    target.currency === null ||
    target.billingInterval === null ||
    target.taxTreatment === null ||
    target.publishedAt === null
  ) {
    return yield* uncertainCheckout("The captured paid Plan terms are unavailable.");
  }
  const assignments = yield* tx.all(
    tables.synza_subscriptions.where({ customerId: operation.customerId }),
  );
  const source = assignments.find((row) => row.id === operation.sourceAssignmentId);
  const sourceVersion = versions.find((row) => row.id === source?.planVersionId);
  if (
    operation.sourceAssignmentId !== null &&
    (!source ||
      !sourceVersion ||
      (sourceVersion.amountMinor !== null &&
        (!operation.sourceSubscriptionId ||
          sourceVersion.planId === target.planId ||
          sourceVersion.currency === null ||
          sourceVersion.currency === target.currency)))
  ) {
    return yield* uncertainCheckout("This purchase requires an unsupported paid replacement.");
  }
  if (operation.requestedPlanId !== target.planId) {
    return yield* uncertainCheckout("Captured purchase intent does not match its Plan version.");
  }
  return {
    ...ownership,
    target,
    source,
    sourceVersion,
  };
});

const CheckoutOwnershipParametersSchema = Schema.Struct({
  mode: Schema.Literal("subscription"),
  customer: Schema.NonEmptyString,
  client_reference_id: Schema.String,
  metadata: Schema.Record(Schema.String, Schema.String),
  subscription_data: Schema.Struct({ metadata: Schema.Record(Schema.String, Schema.String) }),
});

const CheckoutParametersSchema = Schema.Struct({
  ...CheckoutOwnershipParametersSchema.fields,
  currency: Schema.Literals(["usd", "eur"]),
  allowed_payment_method_types: Schema.Array(Schema.Literal("card")),
  adaptive_pricing: Schema.Struct({ enabled: Schema.Literal(false) }),
  allow_promotion_codes: Schema.Literal(false),
  line_items: Schema.Array(
    Schema.Struct({ price: Schema.NonEmptyString, quantity: Schema.Literal(1) }),
  ),
  success_url: Schema.String,
  cancel_url: Schema.String,
  discounts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        coupon: Schema.optionalKey(Schema.String),
        promotion_code: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

export const decodeCheckoutOwnershipRequest = Effect.fnUntraced(function* (
  state: Effect.Success<ReturnType<typeof readCheckoutOwnership>>,
  request: RequestStep,
) {
  const parameters = yield* Schema.decodeUnknownEffect(CheckoutOwnershipParametersSchema)(
    request.parameters,
  ).pipe(Effect.mapError(() => checkoutError("Frozen Checkout parameters are invalid.")));
  const metadata = parameters.metadata;
  const subscriptionMetadata = parameters.subscription_data.metadata;
  if (
    request.method !== "POST" ||
    request.route !== checkoutRoute ||
    request.apiVersion !== stripeApiVersion ||
    !request.accountId ||
    typeof request.livemode !== "boolean" ||
    !request.firstAttemptAt ||
    parameters.client_reference_id !== state.operation.id ||
    metadata[operationMetadataKey] !== state.operation.id ||
    metadata[versionMetadataKey] !== state.operation.planVersionId ||
    metadata[requestMetadataKey] !== request.requestId ||
    subscriptionMetadata[operationMetadataKey] !== state.operation.id ||
    subscriptionMetadata[versionMetadataKey] !== state.operation.planVersionId ||
    subscriptionMetadata[requestMetadataKey] !== request.requestId
  ) {
    return yield* uncertainCheckout("Frozen Checkout identity is inconsistent.");
  }
  return parameters;
});

export const decodeCheckoutRequest = Effect.fnUntraced(function* (
  state: Effect.Success<ReturnType<typeof readCheckoutPurchase>>,
  request: RequestStep,
) {
  yield* decodeCheckoutOwnershipRequest(state, request);
  const parameters = yield* Schema.decodeUnknownEffect(CheckoutParametersSchema, {
    onExcessProperty: "error",
  })(request.parameters).pipe(
    Effect.mapError(() => checkoutError("Frozen Checkout parameters are invalid.")),
  );
  if (
    parameters.line_items.length !== 1 ||
    parameters.allowed_payment_method_types.length !== 1 ||
    parameters.currency !== state.target.currency ||
    !parameters.metadata[productMetadataKey] ||
    Object.keys(parameters.metadata).some(
      (key) => parameters.metadata[key] !== parameters.subscription_data.metadata[key],
    )
  )
    return yield* uncertainCheckout("Frozen Checkout identity is inconsistent.");
  return parameters;
});

export const changeCheckoutRequest = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  requestId: string,
  changes: Partial<RequestStep>,
) {
  yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutOwnership(tx, options.tables, operationId);
      const current = state.requests.find((request) => request.requestId === requestId);
      if (!current) return yield* uncertainCheckout("The original Checkout request is missing.");
      if (state.operation.outcome !== "unresolved") {
        if (!changes.senderFinishedAt)
          return yield* uncertainCheckout("Completed Checkout work cannot change its request.");
        yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
          retainedRequests: compactAcceptedRequests(
            state.operation,
            state.requests.map((request) =>
              request.requestId === requestId
                ? {
                    ...request,
                    senderFinishedAt: changes.senderFinishedAt,
                    ...(state.operation.checkoutSessionId
                      ? {
                          observedResourceId: state.operation.checkoutSessionId,
                        }
                      : {}),
                  }
                : request,
            ),
          ),
        });
        return;
      }
      const next = { ...current, ...changes };
      // A delayed sender cannot turn a verified result back into uncertainty.
      if (current.outcome === "verifiedResult") {
        next.outcome = current.outcome;
      }
      yield* tx.update(options.tables.synza_stripe_subscription, operationId, {
        retainedRequests: state.requests.map((request) =>
          request.requestId === requestId ? next : request,
        ),
      });
    }),
  );
});

export function checkoutPageUrl(value: string | null | undefined) {
  if (!value) return undefined;
  const parsed = Schema.decodeOption(Schema.URLFromString)(value);
  return Option.isSome(parsed) &&
    parsed.value.protocol === "https:" &&
    parsed.value.username === "" &&
    parsed.value.password === ""
    ? parsed.value.href
    : undefined;
}
