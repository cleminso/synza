import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { publicBillingError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import {
  subscribe as subscribeCore,
  type AssignmentTables,
  type SubscriptionTables,
  type PurchaseIntegration,
  type PurchaseInput,
  type SubscribeResult,
  type SubscriptionCallbacks,
} from "synza/subscription";

import type { StripeCustomerTables } from "#customers/association.ts";
import type { InvoiceProjectionTables } from "#invoices/projection.ts";
import { readPurchaseOwnershipState, readPurchaseSource } from "#subscriptions/purchase.ts";
import {
  incompletePurchaseEvidenceError,
  makePurchaseFacts,
  type PurchaseTables,
} from "#subscriptions/purchase.ts";
import { readPaidPurchaseSource } from "#subscriptions/source.ts";

import { continuePaidPurchase } from "./changeFuture.ts";
import { makeSubscriptionRead, type SubscriptionReadTables } from "./read.ts";
import { continueCheckoutPurchase } from "./startPaid.ts";
import { continueUpgradePurchase, readUpgradeCapture } from "./upgrade.ts";

export type PurchaseExecutionConfig = {
  readonly db: JazzDb;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
  readonly on?: SubscriptionCallbacks | undefined;
};
export type PurchaseExecutionTables = PurchaseTables &
  AssignmentTables &
  StripeCustomerTables &
  InvoiceProjectionTables;
export type PaidPurchaseExecutionTables = PurchaseExecutionTables & SubscriptionTables;

export type SubscribeTables = PaidPurchaseExecutionTables & SubscriptionReadTables;
export type SubscribeOptions = {
  readonly db: JazzDb;
  readonly tables: SubscribeTables;
  readonly returnUrlBase?: string | undefined;
  readonly approvedReturnOrigins: readonly string[];
  readonly on?: SubscriptionCallbacks | undefined;
  readonly apiKey?: string | undefined;
  readonly stripeConfig?: PurchaseExecutionConfig["stripeConfig"] | undefined;
};

/** Trusted direct entry point. The host authorizes each call for this Customer. */
export const subscribe = Effect.fnUntraced(function* (
  options: SubscribeOptions,
  input: PurchaseInput,
): Effect.fn.Return<SubscribeResult, SynzaError> {
  return yield* subscribeCore(
    {
      ...options,
      integration: makePurchaseIntegration(options),
      reads: { subscriptions: makeSubscriptionRead(options.tables) },
    },
    input,
  );
});

const unavailable = () =>
  new SynzaError({
    code: "SERVICE_UNAVAILABLE",
    message: "This subscription change requires provider execution.",
  });

// @lat: [[storage#Purchase admission]]
// Admission methods join the caller's acceptance transaction. Continuation
// reads the admitted identity separately, then executes outside database retries.
export function makePurchaseIntegration(options: {
  readonly db: JazzDb;
  readonly tables: PaidPurchaseExecutionTables;
  readonly apiKey?: string | undefined;
  readonly stripeConfig?: PurchaseExecutionConfig["stripeConfig"] | undefined;
  readonly on?: SubscriptionCallbacks | undefined;
}): PurchaseIntegration<SynzaError> {
  const { tables } = options;
  const on = { ...options.on };
  return {
    ...makePurchaseFacts(tables),
    checkSupport: Effect.fnUntraced(function* (transition, invocation) {
      if (!options.apiKey) return yield* Effect.fail(unavailable());
      if (!transition) return yield* Effect.fail(unavailable());
      // @lat: [[billingApi#Return destinations]]
      // These initiation flows can choose Checkout. Reject before binding a generated key.
      if (
        (transition === "startPaid" || transition === "crossCurrency") &&
        (!invocation.successUrl || !invocation.cancelUrl)
      )
        return yield* Effect.fail(
          new SynzaError({
            code: "INVALID_INPUT",
            message: "This purchase requires success and cancel destinations.",
          }),
        );
    }),
    admitOperation: Effect.fnUntraced(function* (tx, purchase) {
      if (!options.apiKey) return yield* Effect.fail(unavailable());
      const extensions = yield* tx.all(
        tables.synza_stripe_subscription.where({ purchaseId: purchase.id }),
      );
      if (extensions.length > 1) return yield* Effect.fail(incompletePurchaseEvidenceError());
      if (extensions.length === 0)
        yield* tx.insert(tables.synza_stripe_subscription, { purchaseId: purchase.id });
      if (purchase.hasBoundSource) {
        const extension = extensions[0];
        if (
          purchase.replacementTiming === "immediate" ||
          extension?.pendingKind === "upgrade" ||
          extension?.upgradeInvoiceId != null ||
          extension?.preparedSourceInvoiceId != null
        ) {
          const ownership = yield* readPurchaseOwnershipState(tx, tables, { id: purchase.id });
          const operation = ownership.operations[0];
          if (ownership.operations.length !== 1 || !operation || !operation.sourceAssignmentId)
            return yield* Effect.fail(incompletePurchaseEvidenceError());
          const assignments = yield* tx.all(
            tables.synza_subscriptions.where({ id: operation.sourceAssignmentId }),
          );
          const source = yield* readPurchaseSource(tx, tables, operation, {
            assignments,
            sourceOwners: ownership.sourceOwners,
          });
          const mappings = yield* tx.all(
            tables.synza_stripe_product.where({ planVersionId: purchase.planVersionId }),
          );
          const mapping = mappings[0];
          if (
            mappings.length !== 1 ||
            !mapping?.mappingVerifiedAt ||
            !mapping.stripePriceId ||
            !mapping.stripeProductId ||
            mapping.publicationScope !== source.mapping.publicationScope
          )
            return yield* Effect.fail(incompletePurchaseEvidenceError());
        } else {
          yield* readPaidPurchaseSource(tx, tables, purchase.id);
        }
      }
    }, Effect.mapError(publicBillingError)),
    continuePurchase: Effect.fnUntraced(function* (operationId, invocation, created) {
      const operation = yield* billingTransaction(options.db, (tx) =>
        Effect.gen(function* () {
          const ownership = yield* readPurchaseOwnershipState(tx, tables, { id: operationId });
          const rows = ownership.operations;
          if (rows.length !== 1 || !rows[0])
            return yield* Effect.fail(incompletePurchaseEvidenceError());
          const operation = rows[0];
          if (
            operation.replacementTiming === "immediate" ||
            operation.pendingKind === "upgrade" ||
            operation.upgradeInvoiceId !== null ||
            operation.preparedSourceInvoiceId !== null
          ) {
            return {
              kind: "upgrade" as const,
              capture: yield* readUpgradeCapture(tx, options, operationId, ownership),
            };
          }
          const kind =
            operation.sourceSubscriptionId !== null
              ? (yield* readPaidPurchaseSource(tx, tables, operationId)).kind
              : "startPaid";
          return { operation, kind };
        }),
      ).pipe(Effect.mapError(publicBillingError));
      if ("capture" in operation && operation.capture !== undefined)
        return yield* continueUpgradePurchase(
          { ...options, on, apiKey: options.apiKey! },
          operation.capture,
        );
      return yield* operation.kind !== "startPaid" && operation.kind !== "crossCurrency"
        ? continuePaidPurchase({ ...options, on, apiKey: options.apiKey! }, operationId)
        : continueCheckoutPurchase(
            { ...options, apiKey: options.apiKey! },
            operationId,
            invocation,
            created,
          );
    }, Effect.mapError(publicBillingError)),
  };
}
