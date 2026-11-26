import { Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import { billingTransaction, CustomerError, PurchaseError, SynzaError } from "synza/effect";
import { prepareStripeCustomerRemoval } from "../customers/removeStripeCustomer.command.ts";
import { RetainedRequestsReadSchema, UpgradeParametersSchema } from "../jazz/stripe.payloads.ts";
import { prepareUpgradeReconciliation } from "../subscriptions/upgradePurchase.ts";
import { paidTransitionStep } from "../subscriptions/paidTransition.storage.ts";
import { customerRequestOptions } from "../customers/customerStripeClient.ts";
import { publicPurchaseError } from "../subscriptions/purchase.storage.ts";
import type { CheckoutOptions } from "../subscriptions/checkoutPurchase.storage.ts";
import type { PaidPurchaseTables } from "../subscriptions/continuePaidPurchase.ts";
import type { SubscriptionCallbacks } from "../subscriptions/subscribe.command.ts";
import { notifySubscriptionChange } from "../subscriptions/subscriptionCallbacks.ts";
import { sameWebhookProcessingInput, type WebhookProcessingInput } from "./webhook.ts";
import { webhookCompletionError } from "./webhookAcceptance.ts";
import { markWebhookProcessed, readWebhookClaim, type WebhookTables } from "./webhook.storage.ts";

type Input = Extract<WebhookProcessingInput, { kind: "upgrade" }>;
type Options = Omit<CheckoutOptions, "tables"> & {
  readonly tables: PaidPurchaseTables & WebhookTables;
  readonly on?: SubscriptionCallbacks | undefined;
};
const unknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "The original upgrade notification cannot be established.",
  });

const readBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: Options,
  input: Input,
) {
  const identity = input.webhookIdentities;
  const associations = yield* tx.all(
    options.tables.synza_stripe_customer.where({ stripeCustomerId: identity.stripeCustomerId }),
  );
  const association = associations[0];
  if (associations.length !== 1 || !association) return yield* Effect.fail(unknown());
  const customers = yield* tx.all(
    options.tables.synza_customers.where({ id: association.customerId }),
  );
  const customer = customers[0];
  if (customers.length !== 1 || !customer) return yield* Effect.fail(unknown());
  const operations = yield* tx.all(
    options.tables.synza_stripe_subscription.where({ customerId: customer.id }),
  );
  const candidates = [];
  for (const operation of operations) {
    if (operation.sourceSubscriptionId !== identity.subscriptionId) continue;
    const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
      operation.retainedRequests ?? [],
    ).pipe(Effect.mapError(unknown));
    const upgrades = requests.filter((request) => paidTransitionStep(request) === "upgrade");
    if (upgrades.length > 1) return yield* Effect.fail(unknown());
    const request = upgrades[0];
    if (!request) continue;
    const exactInvoice = input.invoiceId !== null && request.observedResourceId === input.invoiceId;
    const exactRequest =
      request.requestId === input.requestKey ||
      (input.metadata.synza_operation_id === operation.id &&
        input.metadata.synza_request_id === request.requestId &&
        input.metadata.synza_plan_version_id === operation.planVersionId);
    if (!exactInvoice && !exactRequest) continue;
    if (
      request.observedResourceId &&
      input.invoiceId &&
      request.observedResourceId !== input.invoiceId
    )
      return yield* Effect.fail(unknown());
    const context = request.upgradeContext;
    const parameters = yield* Schema.decodeUnknownEffect(UpgradeParametersSchema, {
      onExcessProperty: "error",
    })(request.parameters).pipe(Effect.mapError(unknown));
    if (
      !context ||
      request.accountId !== identity.accountId ||
      request.livemode !== identity.livemode ||
      request.apiVersion !== customerRequestOptions.apiVersion ||
      request.idempotencyKey !== request.requestId ||
      request.method !== "POST" ||
      request.route !== `/v1/subscriptions/${identity.subscriptionId}` ||
      request.targetResourceId !== identity.subscriptionId ||
      parameters.metadata.synza_operation_id !== operation.id ||
      parameters.metadata.synza_plan_version_id !== operation.planVersionId ||
      parameters.metadata.synza_request_id !== request.requestId
    )
      return yield* Effect.fail(unknown());
    if (
      input.lines.some(
        (line) =>
          line.subscriptionItemId !== parameters.items[0].id ||
          !line.proration ||
          line.periodStartsAt !== parameters.proration_date ||
          line.periodEndsAt !== context.periodEndsAt,
      )
    )
      return yield* Effect.fail(unknown());
    candidates.push({ operation, request, customer });
  }
  if (candidates.length !== 1 || !candidates[0]) return yield* Effect.fail(unknown());
  return candidates[0];
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Both delivery families recover the same frozen upgrade. Receipt ownership
// cannot authorize a second Subscription update or restore cleared future intent.
export const consumeUpgradeNotification = Effect.fnUntraced(function* (
  options: Options,
  claim: { readonly eventRowId: string; readonly claimId: string },
): Effect.fn.Return<{ readonly changed: boolean }, SynzaError> {
  const transaction = <A, E>(body: (tx: JazzTransaction) => Effect.Effect<A, E>) =>
    billingTransaction(options.db, body).pipe(Effect.mapError(publicPurchaseError));
  const initial = yield* transaction((tx) => readWebhookClaim(tx, options.tables, claim));
  if (initial.status === "processed") return { changed: false };
  const input = initial.processingInput;
  if (input.kind !== "upgrade")
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "The upgrade claim is unavailable." }),
    );
  const binding = yield* transaction((tx) => readBinding(tx, options, input));
  const removalId = binding.customer.removalId;
  const cleanup =
    removalId !== null
      ? yield* prepareStripeCustomerRemoval(options, binding.customer.id, removalId).pipe(
          Effect.mapError(publicPurchaseError),
        )
      : undefined;
  const prepared =
    cleanup ||
    binding.operation.outcome === "accepted" ||
    binding.operation.outcome === "terminalUnpaid"
      ? undefined
      : yield* prepareUpgradeReconciliation(options, binding.operation.id, input);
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
        current.operation.id !== binding.operation.id ||
        current.customer.id !== binding.customer.id ||
        current.customer.removalId !== removalId
      )
        return yield* Effect.fail(unknown());
      let changed = false;
      if (cleanup) {
        yield* cleanup(tx).pipe(
          Effect.mapError((error) =>
            error instanceof CustomerError || error instanceof PurchaseError
              ? new SynzaError(error)
              : error,
          ),
        );
      } else if (prepared) {
        const accepted = yield* prepared
          .accept(tx)
          .pipe(
            Effect.mapError((error) =>
              error instanceof CustomerError || error instanceof PurchaseError
                ? new SynzaError(error)
                : error,
            ),
          );
        changed = accepted.changed;
      }
      yield* markWebhookProcessed(tx, options.tables, claim.eventRowId);
      return { changed };
    }),
  ).pipe(Effect.mapError(webhookCompletionError));
  if (accepted.changed) yield* notifySubscriptionChange(options.on, binding.customer.customerId);
  return accepted;
});
