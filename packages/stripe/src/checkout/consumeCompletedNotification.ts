import { Effect } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";
import { billingTransaction, CustomerError, PurchaseError, SynzaError } from "synza/effect";
import { connectStripeCustomer, readAssociation } from "../customer/customer.storage.ts";
import { stripeRequestOptions } from "../internal/stripeRequest.ts";
import { prepareStripeCustomerRemoval } from "../customer/removeStripeCustomer.command.ts";
import { prepareCheckoutActivation } from "./purchase.service.ts";
import {
  makeSubscriptionRead,
  type SubscriptionReadTables,
} from "../subscription/subscription.query.ts";
import {
  checkoutTransaction,
  decodeCheckoutRequest,
  readCheckoutPurchase,
  sameCheckoutRequest,
} from "./purchase.storage.ts";
import type {
  PurchaseExecutionConfig,
  PaidPurchaseExecutionTables as PaidPurchaseTables,
} from "../subscription/purchaseExecution.model.ts";
import { billingOperationError } from "../../../synza/src/error/billingOperationError.ts";
import { resourceId } from "../internal/stripeResource.ts";
import {
  notifySubscriptionChange,
  type SubscriptionCallbacks,
} from "../../../synza/src/subscription/callbacks.service.ts";
import {
  sameWebhookProcessingInput,
  type WebhookProcessingInput,
} from "../webhook/processing.schema.ts";
import { webhookCompletionError } from "../webhook/acceptance.ts";
import {
  markWebhookProcessed,
  readWebhookClaim,
  type WebhookTables,
} from "../webhook/webhook.storage.ts";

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
  const identity = input.webhookIdentities;
  const state = yield* readCheckoutPurchase(tx, options.tables, identity.operationId);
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
    const parameters = yield* decodeCheckoutRequest(state, state.request);
    if (
      state.request.requestId !== input.requestId ||
      parameters.customer !== identity.stripeCustomerId ||
      state.request.outcome === "confirmedFailure" ||
      state.request.accountId !== identity.accountId ||
      state.request.livemode !== identity.livemode ||
      (state.request.observedResourceId !== undefined &&
        state.request.observedResourceId !== input.checkoutSessionId)
    )
      return yield* Effect.fail(unknownEvidence());
  } else if (state.operation.outcome !== "accepted") {
    return yield* Effect.fail(unknownEvidence());
  } else {
    // Accepted replay can outlive pruned request steps. Its exact resources
    // and retained publication scope still bind the original destination.
    const mappings = yield* tx.all(
      options.tables.synza_stripe_product.where({ planVersionId: identity.planVersionId }),
    );
    if (
      mappings.length !== 1 ||
      mappings[0]?.publicationScope !== `${identity.accountId}:${identity.livemode}`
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
    if (
      connection.accountId !== input.webhookIdentities.accountId ||
      connection.livemode !== input.webhookIdentities.livemode
    )
      return yield* Effect.fail(unknownEvidence());
    if (removalId !== null) {
      // The event-linked request cannot be classified as never sent. Accepted
      // history can outlive pruned steps; retained senders must be stopped.
      if (binding.request && !binding.request.senderFinishedAt)
        return yield* Effect.fail(unknownEvidence());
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
            resourceId(session.subscription) !== input.webhookIdentities.subscriptionId
          )
            throw unknownEvidence();
          return session;
        },
        catch: unknownEvidence,
      });
      const prepared = yield* prepareCheckoutActivation(
        options,
        binding.operation.id,
        binding.request!,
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
      if (!sameWebhookProcessingInput(input, currentClaim.processingInput))
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Stored webhook input changed." }),
        );
      if (currentClaim.status === "processed") return { changed: false };
      const current = yield* readBinding(tx, options, input);
      if (
        current.customer.id !== binding.customer.id ||
        current.customer.removalId !== removalId ||
        (current.operation.outcome !== "accepted" &&
          (!current.request ||
            !binding.request ||
            !sameCheckoutRequest(current.request, binding.request)))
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
