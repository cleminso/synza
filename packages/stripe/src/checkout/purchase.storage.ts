import { Effect, Option, Schema, Struct } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";
import type Stripe from "stripe";
import { billingTransaction, SynzaError, type AssignmentTables } from "synza/effect";
import type { StripeCustomerTables } from "../customer/customer.storage.ts";
import {
  CapturedIntentSchema,
  RetainedRequestsReadSchema,
  RequestStepSchema,
  type RequestStep,
} from "../jazz/stripe.payloads.ts";
import { stripeApiVersion } from "../internal/stripeRequest.ts";
import type { PurchaseOperation, PurchaseTables } from "../subscription/purchase.storage.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";
import type { InvoiceEvidenceTables } from "../subscription/invoiceEvidence.storage.ts";

export type CheckoutTables = PurchaseTables &
  AssignmentTables &
  StripeCustomerTables &
  InvoiceEvidenceTables;
export type CheckoutOptions = {
  readonly db: JazzDb;
  readonly tables: CheckoutTables;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
};
export type CheckoutReadTables = Pick<
  PurchaseTables,
  "synza_customers" | "synza_products" | "synza_subscriptions" | "synza_stripe_subscription"
>;
export type CheckoutRecoveryOptions = Omit<CheckoutOptions, "tables"> & {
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
      "idempotencyKey",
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

export const readCheckoutPurchase = Effect.fnUntraced(function* (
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
  const versions = yield* tx.all(tables.synza_products);
  const target = versions.find((row) => row.id === operation.planVersionId);
  if (
    customers.length !== 1 ||
    !customer ||
    !target ||
    operation.requestedTransition !== "selectPlan"
  ) {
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
  const capturedIntent = yield* Schema.decodeUnknownEffect(CapturedIntentSchema)(
    operation.capturedIntent,
  ).pipe(Effect.mapError(() => checkoutError("Captured purchase intent is invalid.")));
  if (capturedIntent.planId !== target.planId) {
    return yield* uncertainCheckout("Captured purchase intent does not match its Plan version.");
  }
  const requests =
    operation.retainedRequests === null
      ? []
      : yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
          operation.retainedRequests,
        ).pipe(Effect.mapError(() => checkoutError("Checkout request evidence is invalid.")));
  const checkoutRequests = requests.filter((request) => request.route === checkoutRoute);
  if (checkoutRequests.length > 1) {
    return yield* uncertainCheckout("The purchase has conflicting Checkout requests.");
  }
  return {
    operation,
    customer,
    target,
    source,
    sourceVersion,
    capturedIntent,
    requests,
    request: checkoutRequests[0],
  };
});

const CheckoutParametersSchema = Schema.Struct({
  mode: Schema.Literal("subscription"),
  customer: Schema.NonEmptyString,
  currency: Schema.Literals(["usd", "eur"]),
  allowed_payment_method_types: Schema.Array(Schema.Literal("card")),
  adaptive_pricing: Schema.Struct({ enabled: Schema.Literal(false) }),
  allow_promotion_codes: Schema.Literal(false),
  client_reference_id: Schema.String,
  line_items: Schema.Array(
    Schema.Struct({ price: Schema.NonEmptyString, quantity: Schema.Literal(1) }),
  ),
  success_url: Schema.String,
  cancel_url: Schema.String,
  metadata: Schema.Record(Schema.String, Schema.String),
  subscription_data: Schema.Struct({ metadata: Schema.Record(Schema.String, Schema.String) }),
  discounts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        coupon: Schema.optionalKey(Schema.String),
        promotion_code: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

export const decodeCheckoutRequest = Effect.fnUntraced(function* (
  state: Effect.Success<ReturnType<typeof readCheckoutPurchase>>,
  request: RequestStep,
) {
  const parameters = yield* Schema.decodeUnknownEffect(CheckoutParametersSchema)(
    request.parameters,
  ).pipe(Effect.mapError(() => checkoutError("Frozen Checkout parameters are invalid.")));
  const metadata = parameters.metadata;
  const subscriptionMetadata = parameters.subscription_data.metadata;
  if (
    request.method !== "POST" ||
    request.route !== checkoutRoute ||
    request.apiVersion !== stripeApiVersion ||
    request.idempotencyKey !== request.requestId ||
    !request.accountId ||
    typeof request.livemode !== "boolean" ||
    !request.firstAttemptAt ||
    parameters.line_items.length !== 1 ||
    parameters.allowed_payment_method_types.length !== 1 ||
    parameters.currency !== state.target.currency ||
    parameters.client_reference_id !== state.operation.id ||
    parameters.success_url !== state.capturedIntent.successUrl ||
    parameters.cancel_url !== state.capturedIntent.cancelUrl ||
    metadata[operationMetadataKey] !== state.operation.id ||
    metadata[versionMetadataKey] !== state.operation.planVersionId ||
    metadata[requestMetadataKey] !== request.requestId ||
    !metadata[productMetadataKey] ||
    Object.keys(metadata).some((key) => metadata[key] !== subscriptionMetadata[key])
  ) {
    return yield* uncertainCheckout("Frozen Checkout identity is inconsistent.");
  }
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
      const state = yield* readCheckoutPurchase(tx, options.tables, operationId);
      const current = state.requests.find((request) => request.requestId === requestId);
      if (!current) return yield* uncertainCheckout("The original Checkout request is missing.");
      const next = { ...current, ...changes };
      // A delayed sender cannot turn a verified result back into uncertainty.
      if (current.outcome === "verifiedResult") {
        next.outcome = current.outcome;
        next.observedResourceId = current.observedResourceId;
        next.outcomeObservedAt = current.outcomeObservedAt;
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
