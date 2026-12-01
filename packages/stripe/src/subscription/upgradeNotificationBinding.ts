import { Effect, Schema } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "synza/error";

import { RetainedRequestsReadSchema } from "#jazz/stripe.payloads.ts";

import { checkOperationCorrelation } from "./acceptedRequestEvidence.ts";
import type { PaidPurchaseTables } from "./paidPurchase.storage.ts";
import { decodeUpgradeRequest } from "./paidTransition.storage.ts";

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
// Notification correlation selects the original operation. The shared provider
// verifier, not notification line terms, establishes its permitted outcome.
export const readUpgradeNotificationBinding = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  options: { readonly tables: UpgradeBindingTables },
  input: {
    readonly stripeCustomerId: string;
    readonly subscriptionId: string;
    readonly accountId: string;
    readonly livemode: boolean;
    readonly type: string;
    readonly invoiceId: string | null;
    readonly requestKey: string | null;
    readonly operationId: string | null;
    readonly planVersionId: string | null;
    readonly metadataRequestId: string | null;
  },
) {
  const identity = input;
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
    yield* checkOperationCorrelation(operation, requests).pipe(Effect.mapError(unknown));
    const upgrades = requests.filter((request) => request.step === "upgrade");
    if (upgrades.length > 1) return yield* Effect.fail(unknown());
    const request = upgrades[0];
    const requestId = operation.upgradeRequestId ?? request?.requestId;
    const invoiceId = operation.upgradeInvoiceId ?? request?.observedResourceId;
    if (!requestId) {
      if (
        operation.preparedSourceInvoiceId !== null &&
        input.operationId === operation.id &&
        input.planVersionId === operation.planVersionId
      )
        return yield* Effect.fail(unknown());
      continue;
    }
    if (operation.outcome === "unresolved" && !invoiceId) unboundUpgrade = true;
    const exactInvoice = input.invoiceId !== null && invoiceId === input.invoiceId;
    const exactRequest =
      requestId === input.requestKey ||
      (input.operationId === operation.id &&
        input.metadataRequestId === requestId &&
        input.planVersionId === operation.planVersionId);
    if (!exactInvoice && !exactRequest) continue;
    if (invoiceId && input.invoiceId && invoiceId !== input.invoiceId) {
      if (requestId === input.requestKey) return yield* Effect.fail(unknown());
      // Copied target metadata cannot replace the frozen original invoice.
      continue;
    }
    if (operation.outcome === "accepted" || operation.outcome === "terminalUnpaid") {
      if (!operation.upgradeRequestId || !operation.upgradeInvoiceId)
        return yield* Effect.fail(unknown());
    } else {
      if (!request) return yield* Effect.fail(unknown());
      yield* decodeUpgradeRequest(request, operation).pipe(Effect.mapError(unknown));
    }
    if (operation.accountId !== identity.accountId || operation.livemode !== identity.livemode)
      return yield* Effect.fail(unknown());
    candidates.push({ operation, request, customer });
  }
  // An unresolved, unbound request may still own this delivery. Do not treat
  // missing correlation as observation-only success.
  if (
    candidates.length === 0 &&
    !unboundUpgrade &&
    input.invoiceId !== null &&
    input.type.startsWith("invoice.")
  )
    return undefined;
  if (candidates.length !== 1 || !candidates[0]) return yield* Effect.fail(unknown());
  return candidates[0];
});
