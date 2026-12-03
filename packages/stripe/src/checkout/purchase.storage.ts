import { Effect, Option, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import type { StripeCustomerTables } from "#customer/customer.storage.ts";
import {
  buildCheckoutParameters,
  type PurchaseRequest as RequestStep,
} from "#subscription/paidTransition.storage.ts";
import {
  checkOperationCorrelation,
  purchaseActionRequestId,
  retireAcceptedAction,
} from "#subscription/purchase.storage.ts";
import {
  type PurchaseTables,
  readPurchaseActionIdentity,
  readPurchaseOperations,
  type PurchaseActionIdentity,
} from "#subscription/purchase.storage.ts";
import type {
  PurchaseExecutionConfig,
  PurchaseExecutionTables,
} from "#subscription/purchaseExecution.model.ts";
import { readPurchaseOwnership } from "#subscription/purchaseReader.storage.ts";

export type CheckoutTables = PurchaseExecutionTables;
export type CheckoutOptions = PurchaseExecutionConfig & {
  readonly tables: CheckoutTables;
};
export type CheckoutReadTables = PurchaseTables &
  Pick<StripeCustomerTables, "synza_stripe_customer">;
export type CheckoutRecoveryOptions = PurchaseExecutionConfig & {
  readonly tables: CheckoutReadTables;
};

export const operationMetadataKey = "synza_operation_id";
export const versionMetadataKey = "synza_plan_version_id";
export const requestMetadataKey = "synza_request_id";
export const productMetadataKey = "synza_product_id";

export const checkoutError = (message: string) =>
  new SynzaError({ code: "OUTCOME_UNKNOWN", message });
export const uncertainCheckout = (message: string) => Effect.fail(checkoutError(message));

export const sameCheckoutRequest = (left: PurchaseActionIdentity, right: PurchaseActionIdentity) =>
  left.requestId === right.requestId &&
  left.accountId === right.accountId &&
  left.livemode === right.livemode &&
  left.step === right.step &&
  left.firstAttemptAt.getTime() === right.firstAttemptAt.getTime();

export function checkoutTransaction<A, E>(
  options: Pick<CheckoutOptions, "db">,
  body: (tx: JazzTransaction) => Effect.Effect<A, E>,
) {
  return billingTransaction(options.db, body).pipe(Effect.mapError(billingOperationError));
}

// @lat: [[purchases#Reentry and replay]]
// Replay and sender completion must not revalidate historical commercial terms.
export const readCheckoutOwnership = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CheckoutReadTables,
  operationId: string,
) {
  const rows = yield* readPurchaseOwnership(tx, tables, { id: operationId });
  const operation = rows[0];
  if (rows.length !== 1 || !operation) {
    return yield* uncertainCheckout("The original purchase operation is unavailable.");
  }
  const customers = yield* tx.all(tables.synza_customers.where({ id: operation.customerId }));
  const customer = customers[0];
  if (customers.length !== 1 || !customer)
    return yield* uncertainCheckout("The original purchase linkage is invalid.");
  const action = yield* readPurchaseActionIdentity(operation);
  yield* checkOperationCorrelation(operation, action);
  const associations = yield* tx.all(
    tables.synza_stripe_customer.where({ customerId: customer.id }),
  );
  if (associations.length > 1)
    return yield* uncertainCheckout("The Customer association is ambiguous.");
  return {
    operation,
    customer,
    action,
    stripeCustomerId: associations[0]?.stripeCustomerId ?? null,
    request: action?.step === undefined ? action : undefined,
  };
});

export const readCheckoutPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: CheckoutReadTables,
  operationId: string,
) {
  const ownership = yield* readCheckoutOwnership(tx, tables, operationId);
  const operations = yield* readPurchaseOperations(tx, tables, { id: operationId });
  const operation = operations[0];
  if (operations.length !== 1 || !operation || operation.requestedTransition !== "selectPlan")
    return yield* uncertainCheckout("The original purchase linkage is invalid.");
  const mappings = yield* tx.all(
    tables.synza_stripe_product.where({ planVersionId: operation.planVersionId }),
  );
  const mapping = mappings[0];
  if (
    mappings.length !== 1 ||
    !mapping?.mappingVerifiedAt ||
    !mapping.stripePriceId ||
    !mapping.stripeProductId ||
    (operation.accountId !== null &&
      mapping.publicationScope !== `${operation.accountId}:${operation.livemode}`)
  )
    return yield* uncertainCheckout("The exact version mapping is unavailable.");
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
    operation,
    target,
    source,
    sourceVersion,
    mapping,
  };
});

export const decodeCheckoutRequest = Effect.fnUntraced(function* (
  state: Effect.Success<ReturnType<typeof readCheckoutPurchase>>,
  request: RequestStep,
) {
  if (
    request.accountId !== state.operation.accountId ||
    request.livemode !== state.operation.livemode ||
    request.requestId !== purchaseActionRequestId(state.operation, "checkout")
  ) {
    return yield* uncertainCheckout("Frozen Checkout identity is inconsistent.");
  }
  const { stripeCustomerId, target, mapping, operation } = state;
  const successUrl = request.parameters.success_url;
  const cancelUrl = request.parameters.cancel_url;
  if (
    !stripeCustomerId ||
    !target.currency ||
    !mapping.stripePriceId ||
    !mapping.stripeProductId ||
    request.parameters.customer !== stripeCustomerId ||
    typeof successUrl !== "string" ||
    !successUrl ||
    typeof cancelUrl !== "string" ||
    !cancelUrl
  )
    return yield* uncertainCheckout("Frozen Checkout inputs are incomplete.");
  return buildCheckoutParameters({
    operationId: operation.id,
    planVersionId: operation.planVersionId,
    requestId: request.requestId,
    stripeCustomerId,
    currency: target.currency,
    priceId: mapping.stripePriceId,
    productId: mapping.stripeProductId,
    successUrl,
    cancelUrl,
  });
});

export const finishCheckoutSender = Effect.fnUntraced(function* (
  options: CheckoutRecoveryOptions,
  operationId: string,
  requestId: string,
  senderRevision: string,
) {
  yield* checkoutTransaction(options, (tx) =>
    Effect.gen(function* () {
      const state = yield* readCheckoutOwnership(tx, options.tables, operationId);
      const current = state.action;
      if (!current || current.requestId !== requestId) return;
      if (current.senderRevision !== null) return;
      const completed = { ...state.operation, pendingSenderRevision: senderRevision };
      yield* tx.update(options.tables.synza_stripe_subscription, state.operation.stripeId, {
        pendingSenderRevision: senderRevision,
        ...retireAcceptedAction(completed),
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
