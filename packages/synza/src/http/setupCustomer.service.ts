import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import { resolveReturnDestination } from "../billing/returnDestination.model.ts";
import type { CustomerProvider, CustomerTables } from "../customer/customer.ts";
import { upsertCustomerWithNotification } from "../customer/upsertCustomer.command.ts";
import { SynzaError } from "../error/synzaError.ts";
import { billingOperationError } from "../error/billingOperationError.ts";
import {
  notifySubscriptionChange,
  type SubscriptionCallbacks,
} from "../subscription/callbacks.service.ts";
import {
  preparePurchase,
  resolvePurchaseIntent,
} from "../subscription/purchaseAdmission.service.ts";
import type {
  PurchaseCoreTables,
  PurchaseStore,
} from "../subscription/purchaseIntegration.model.ts";
import type { BillingCommand, CustomerIdentity } from "./billing.handler.ts";
import type { BillingReads } from "../billing/billingRead.model.ts";

// @lat: [[setupCustomer#Execution flow]]
// Setup shares public upsert acceptance, reconciliation, and default notifications.
// Its extra precondition reads retained intent before any automatic setup writes.
export const setupHttpCustomer = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: CustomerTables & PurchaseCoreTables;
    readonly customerProvider: CustomerProvider;
    readonly purchaseIntegration: PurchaseStore<SynzaError>;
    readonly on?: SubscriptionCallbacks | undefined;
    readonly reads: Pick<BillingReads, "subscriptions">;
    readonly returnUrlBase?: string | undefined;
    readonly approvedReturnOrigins: readonly string[];
  },
  identity: CustomerIdentity,
  action: BillingCommand,
) {
  const profile = {
    id: identity.customerId,
    email: identity.email,
    name: identity.name,
    metadata: identity.metadata,
  };
  const notify = (customerId: string) => notifySubscriptionChange(options, customerId);
  if (action.action === "customerPortal") {
    const returnUrl = yield* Effect.try({
      try: () =>
        resolveReturnDestination(action.input.returnUrl, options.returnUrlBase, [
          ...options.approvedReturnOrigins,
        ]),
      catch: (error) =>
        error instanceof SynzaError
          ? error
          : new SynzaError({ code: "INVALID_INPUT", message: "Invalid return destination." }),
    });
    yield* upsertCustomerWithNotification(
      options.db,
      options.tables,
      profile,
      options.customerProvider,
      notify,
    ).pipe(Effect.mapError((error) => new SynzaError(error)));
    return {
      action: "customerPortal" as const,
      input: { customerId: identity.customerId, returnUrl },
    };
  }
  const prepared = yield* preparePurchase(options, {
    ...action.input,
    customerId: identity.customerId,
  }).pipe(Effect.mapError(billingOperationError));
  yield* upsertCustomerWithNotification(
    options.db,
    options.tables,
    profile,
    options.customerProvider,
    notify,
    (tx, existing) =>
      resolvePurchaseIntent(tx, prepared, options.purchaseIntegration, existing).pipe(
        Effect.map((intent) =>
          intent.kind === "retained" && intent.operation.outcome !== "unresolved"
            ? ("skip" as const)
            : ("setup" as const),
        ),
        Effect.mapError(billingOperationError),
      ),
  ).pipe(Effect.mapError(billingOperationError));
  // Preserve caller paths. Authoritative admission must compare them with its captured base.
  return { action: "subscribe" as const, input: prepared.request };
});
