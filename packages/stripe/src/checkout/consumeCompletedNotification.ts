import { Effect } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { CustomerError } from "synza/customer";
import { billingOperationError, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import { PurchaseError } from "synza/subscription";
import { notifySubscriptionChange, type SubscriptionCallbacks } from "synza/subscription";

import { connectStripeCustomer, readAssociation } from "#customer/customer.storage.ts";
import { prepareStripeCustomerRemoval } from "#customer/removeStripeCustomer.command.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { resourceId } from "#internal/stripeResource.ts";
import type {
  PurchaseExecutionConfig,
  PaidPurchaseExecutionTables as PaidPurchaseTables,
} from "#subscription/purchaseExecution.model.ts";
import {
  makeSubscriptionRead,
  type SubscriptionReadTables,
} from "#subscription/subscription.query.ts";
import { webhookCompletionError } from "#webhook/acceptance.ts";
import {
  sameWebhookProcessingInput,
  type WebhookProcessingInput,
} from "#webhook/processing.schema.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  type WebhookTables,
} from "#webhook/webhook.storage.ts";

import { prepareCheckoutActivation } from "./purchase.service.ts";
import {
  checkoutTransaction,
  decodeCheckoutRequest,
  decodeCheckoutOwnershipRequest,
  readCheckoutOwnership,
  readCheckoutPurchase,
  sameCheckoutRequest,
} from "./purchase.storage.ts";

type Input = Extract<WebhookProcessingInput, { kind: "checkoutCompleted" }>;
type Options = PurchaseExecutionConfig & {
  readonly tables: PaidPurchaseTables & WebhookTables & SubscriptionReadTables;
  readonly on?: SubscriptionCallbacks | undefined;
};
const unknownEvidence = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Checkout completion requires original purchase evidence.",
  });

const readBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: Options,
  input: Input,
) {
  const identity = input;
  const state = yield* readCheckoutOwnership(tx, options.tables, identity.operationId);
  const association = yield* readAssociation(tx, options.tables, state.customer.id).pipe(
    Effect.mapError((error) => (error instanceof CustomerError ? new SynzaError(error) : error)),
  );
  if (
    state.operation.planVersionId !== identity.planVersionId ||
    association?.stripeCustomerId !== identity.stripeCustomerId ||
    (state.operation.checkoutSessionId !== null &&
      state.operation.checkoutSessionId !== input.checkoutSessionId) ||
    (state.operation.subscriptionId !== null &&
      state.operation.subscriptionId !== identity.subscriptionId) ||
    (state.operation.outcome === "accepted" &&
      (state.operation.checkoutSessionId !== input.checkoutSessionId ||
        state.operation.subscriptionId !== identity.subscriptionId)) ||
    (state.operation.outcome !== "unresolved" &&
      state.operation.outcome !== "accepted" &&
      !(state.customer.removalId !== null && state.operation.outcomeReason === "CUSTOMER_REMOVED"))
  )
    return yield* Effect.fail(unknownEvidence());
  if (state.request) {
    if (
      state.request.requestId !== input.metadataRequestId ||
      state.request.outcome === "confirmedFailure" ||
      state.request.accountId !== identity.accountId ||
      state.request.livemode !== identity.livemode
    )
      return yield* Effect.fail(unknownEvidence());
    if (state.operation.outcome !== "accepted") {
      const parameters =
        state.customer.removalId !== null
          ? yield* decodeCheckoutOwnershipRequest(state, state.request)
          : yield* decodeCheckoutRequest(
              yield* readCheckoutPurchase(tx, options.tables, identity.operationId),
              state.request,
            );
      if (parameters.customer !== identity.stripeCustomerId)
        return yield* Effect.fail(unknownEvidence());
    }
  } else if (
    state.operation.outcome !== "accepted" &&
    (state.operation.checkoutSessionId !== input.checkoutSessionId ||
      state.operation.subscriptionId !== identity.subscriptionId ||
      !state.operation.appliedPriceId ||
      !state.operation.appliedSubscriptionItemId)
  ) {
    return yield* Effect.fail(unknownEvidence());
  } else {
    // Accepted replay can outlive pruned request steps. Its exact resources
    // and retained publication scope still bind the original destination.
    if (
      state.operation.accountId !== identity.accountId ||
      state.operation.livemode !== identity.livemode
    )
      return yield* Effect.fail(unknownEvidence());
  }
  return state;
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Notifications continue the original Checkout, including its source cancellation.
// They never admit or substitute a purchase. Removal keeps its accepted work.
export const consumeCheckoutCompleted = Effect.fnUntraced(function* (
  options: Options,
  claim: { readonly eventRowId: string; readonly claimId: string },
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const initial = yield* checkoutTransaction(options, (tx) =>
    readWebhookClaim(tx, options.tables, claim),
  );
  if (initial.status === "processed") return { changed: false };
  const input = initial.processingInput;
  if (input.kind !== "checkoutCompleted")
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The Checkout claim is unavailable." }),
    );
  const binding = yield* checkoutTransaction(options, (tx) => readBinding(tx, options, input));
  const removalId = binding.customer.removalId;
  let accept:
    | ((
        tx: JazzTransaction,
      ) => Effect.Effect<
        { readonly changed: boolean } | void,
        SynzaError | CustomerError | PurchaseError | JazzError
      >)
    | undefined;
  if (removalId !== null || binding.operation.outcome !== "accepted") {
    const connection = yield* connectStripeCustomer(options).pipe(
      Effect.mapError(billingOperationError),
    );
    if (connection.accountId !== input.accountId || connection.livemode !== input.livemode)
      return yield* Effect.fail(unknownEvidence());
    if (removalId !== null) {
      // Removal independently verifies the original Session and its closure.
      // A retained result label alone does not waive its sender-safety checks.
      const prepared = yield* prepareStripeCustomerRemoval(
        options,
        binding.customer.id,
        removalId,
      ).pipe(Effect.mapError(billingOperationError));
      accept = prepared;
    } else {
      const session = yield* Effect.tryPromise({
        try: async () => {
          const session = await connection.stripe.checkout.sessions.retrieve(
            input.checkoutSessionId,
            {},
            stripeRequestOptions,
          );
          if (
            session.id !== input.checkoutSessionId ||
            resourceId(session.subscription) !== input.subscriptionId
          )
            throw unknownEvidence();
          return session;
        },
        catch: unknownEvidence,
      });
      const prepared = yield* prepareCheckoutActivation(
        options,
        binding.operation.id,
        binding.request,
        session,
        connection,
      );
      if (prepared.kind !== "ready") return yield* Effect.fail(unknownEvidence());
      accept = prepared.accept;
    }
  }
  const accepted = yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const currentClaim = yield* readWebhookClaim(tx, options.tables, claim);
      if (currentClaim.status === "processed") return { changed: false };
      if (!sameWebhookProcessingInput(input, currentClaim.processingInput))
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Stored webhook input changed." }),
        );
      const current = yield* readBinding(tx, options, input);
      if (
        current.customer.id !== binding.customer.id ||
        current.customer.removalId !== removalId ||
        (current.operation.outcome !== "accepted" &&
          current.request &&
          (!binding.request || !sameCheckoutRequest(current.request, binding.request))) ||
        (binding.operation.checkoutSessionId !== null &&
          current.operation.checkoutSessionId !== binding.operation.checkoutSessionId)
      )
        return yield* Effect.fail(unknownEvidence());
      const result = accept
        ? yield* accept(tx).pipe(
            Effect.mapError((error) =>
              error instanceof CustomerError || error instanceof PurchaseError
                ? new SynzaError(error)
                : error,
            ),
          )
        : undefined;
      yield* markWebhookProcessed(tx, options.tables, claim.eventRowId);
      return { changed: result?.changed ?? false };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
  if (accepted.changed)
    yield* notifySubscriptionChange(
      { ...options, reads: { subscriptions: makeSubscriptionRead(options.tables) } },
      binding.customer.customerId,
    );
  return accepted;
});
