import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "synza/error";
import { selectPaidPurchaseTransition, type PurchaseVersion } from "synza/subscription";

import type { PaidPurchaseTables } from "./paidPurchase.storage.ts";
import {
  checkOperationCorrelation,
  purchaseActionRequestId,
  readPurchaseOperations,
} from "./purchase.storage.ts";
import type { PurchaseOperation } from "./purchase.storage.ts";
import { readPurchaseActionIdentity } from "./purchase.storage.ts";
import { readPreparedSource } from "./subscriptionFacts.ts";

export type UpgradeBindingTables = PaidPurchaseTables;
const unknown = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "The original upgrade notification cannot be established.",
  });

// Read-only evidence needs original native identity and charge terms, not a wire body.
export const readUpgradeAction = Effect.fnUntraced(function* (operation: PurchaseOperation) {
  const base = yield* readPurchaseActionIdentity(operation);
  if (!base || operation.pendingKind !== "upgrade") return undefined;
  return yield* Effect.try({
    try: () => {
      const source = readPreparedSource(operation, true);
      const prorationDate = Math.floor(base.firstAttemptAt.getTime() / 1000);
      if (
        !operation.accountId ||
        operation.livemode === null ||
        !source.invoiceId ||
        prorationDate === null ||
        !Number.isSafeInteger(prorationDate) ||
        prorationDate < source.periodStartsAt ||
        prorationDate >= source.boundary
      )
        throw unknown();
      return { ...base, step: "upgrade" as const };
    },
    catch: unknown,
  });
});

// @lat: [[purchases#Identity and captured intent]]
// A retained legacy action permits original-result verification, not a new update.
export const readPaidPurchaseTransition = Effect.fnUntraced(function* (
  operation: PurchaseOperation,
  source: PurchaseVersion,
  target: PurchaseVersion,
) {
  const action = yield* readUpgradeAction(operation);
  yield* checkOperationCorrelation(operation, action);
  const kind = selectPaidPurchaseTransition(
    source,
    target,
    operation.requestedTransition === "resume",
    operation.replacementTiming,
  );
  const legacyUpgrade =
    operation.replacementTiming === null &&
    operation.requestedTransition === "selectPlan" &&
    (source.billingInterval === "month" || source.billingInterval === "year") &&
    source.billingInterval === target.billingInterval &&
    action !== undefined &&
    selectPaidPurchaseTransition(source, target, false, "immediate") === "upgrade";
  return { kind: legacyUpgrade ? ("upgrade" as const) : kind, action };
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
  const operations = yield* readPurchaseOperations(tx, options.tables, { customerId: customer.id });
  const candidates = [];
  let unboundUpgrade = false;
  for (const operation of operations) {
    if (operation.sourceSubscriptionId !== identity.subscriptionId) continue;
    const action = yield* readUpgradeAction(operation);
    yield* checkOperationCorrelation(operation, action).pipe(Effect.mapError(unknown));
    const request = action;
    const requestId = operation.upgradeInvoiceId
      ? purchaseActionRequestId(operation, "upgrade")
      : request?.requestId;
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
    const removalClosure =
      customer.removalId !== null &&
      operation.outcome === "closedWithoutActivation" &&
      operation.terminalReason === "CUSTOMER_REMOVED";
    if ((operation.outcome === "unresolved" || removalClosure) && !invoiceId) unboundUpgrade = true;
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
    if (operation.outcome === "accepted" || operation.outcome === "closedWithoutActivation") {
      // @lat: [[purchases#Retention and closure]]
      // Removal cleanup needs the original action, not proof of upgrade payment.
      if (!operation.upgradeInvoiceId && !(removalClosure && request && exactRequest))
        return yield* Effect.fail(unknown());
    } else {
      if (!request) return yield* Effect.fail(unknown());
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
