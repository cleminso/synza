import { Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import { SynzaError } from "synza/effect";
import { customerRequestOptions } from "../customers/customerStripeClient.ts";
import { RetainedRequestsReadSchema, UpgradeParametersSchema } from "../jazz/stripe.payloads.ts";
import type { PaidPurchaseTables } from "../subscriptions/continuePaidPurchase.ts";
import { paidTransitionStep } from "../subscriptions/paidTransition.storage.ts";

export type UpgradeBindingTables = Pick<
  PaidPurchaseTables,
  "synza_customers" | "synza_stripe_customer" | "synza_stripe_subscription"
>;
const unknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "The original upgrade notification cannot be established.",
  });

// @lat: [[stripe#Subscription operations]]
// Both full upgrade receipts and incomplete invoice snapshots must use the
// same applicability rule. Missing line evidence cannot authorize reconciliation.
export const readUpgradeNotificationBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: { readonly tables: UpgradeBindingTables },
  input: {
    readonly webhookIdentities: {
      readonly stripeCustomerId: string;
      readonly subscriptionId: string;
      readonly accountId: string;
      readonly livemode: boolean;
      readonly type: string;
    };
    readonly invoiceId: string | null;
    readonly requestKey: string | null;
    readonly metadata: Readonly<Record<string, string>>;
    readonly lines?:
      | readonly {
          readonly subscriptionItemId: string;
          readonly proration: boolean;
          readonly periodStartsAt: number;
          readonly periodEndsAt: number;
        }[]
      | undefined;
  },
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
  let unboundUpgrade = false;
  for (const operation of operations) {
    if (operation.sourceSubscriptionId !== identity.subscriptionId) continue;
    const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
      operation.retainedRequests ?? [],
    ).pipe(Effect.mapError(unknown));
    const upgrades = requests.filter((request) => paidTransitionStep(request) === "upgrade");
    if (upgrades.length > 1) return yield* Effect.fail(unknown());
    const request = upgrades[0];
    if (!request) continue;
    if (operation.outcome === "unresolved" && !request.observedResourceId) unboundUpgrade = true;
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
    ) {
      if (request.requestId === input.requestKey) return yield* Effect.fail(unknown());
      // Copied target metadata cannot replace the frozen original invoice.
      continue;
    }
    const context = request.upgradeContext;
    const parameters = yield* Schema.decodeUnknownEffect(UpgradeParametersSchema, {
      onExcessProperty: "error",
    })(request.parameters).pipe(Effect.mapError(unknown));
    if (
      !context ||
      !input.lines ||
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
  // An unresolved, unbound request may still own this delivery. Do not treat
  // missing correlation as observation-only success.
  if (
    candidates.length === 0 &&
    !unboundUpgrade &&
    input.invoiceId !== null &&
    input.webhookIdentities.type.startsWith("invoice.")
  )
    return undefined;
  if (candidates.length !== 1 || !candidates[0]) return yield* Effect.fail(unknown());
  return candidates[0];
});
