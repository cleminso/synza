/* Expose transaction-local billing operations and the payment provider contract. */
import type { Effect } from "effect";
import type { CreateJazzOptions } from "jazz-tools/backend";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import type { SynzaErrorCode } from "./api/error.ts";
import type { CatalogProvider } from "./catalog/publication.ts";
import type { Removal } from "./customer/delete.ts";
import type { app, SynzaCustomer } from "./jazz/bindings/jazz.generated.ts";
import type { PurchaseProvider } from "./purchase/operations.ts";
import type { SubscriptionProvider } from "./subscription/paidStart.ts";
import type { Observations } from "./subscription/summary.ts";

export interface PaymentAction {
  readonly type: string;
}
type Failure = { readonly _tag: string };
export type Notify = (customerId: string) => Effect.Effect<void>;

export interface PaymentProvider<Action extends PaymentAction = PaymentAction> {
  readonly app: typeof app;
  readonly permissions: CreateJazzOptions["permissions"];
  readonly destination: string;
  readonly connect: (db: JazzDb, tables: typeof app) => ProviderOperations<Action>;
  readonly errorCode: (error: unknown) => SynzaErrorCode | undefined;
}

interface ProviderOperations<Action extends PaymentAction> {
  readonly catalog: CatalogProvider;
  readonly customer: CustomerProvider;
  readonly purchase: PurchaseProvider<Action, Failure>;
  readonly subscription: SubscriptionProvider<Action, Failure>;
  readonly webhook: (request: Request, notify?: Notify) => Effect.Effect<void, Failure>;
}

export interface CustomerProvider {
  readonly sync: (customer: SynzaCustomer) => Effect.Effect<void, Failure>;
  readonly observations: Observations<Failure>;
  readonly prepareDelete: (
    tx: JazzTransaction,
    customerId: string,
  ) => Effect.Effect<Removal<Failure, Failure>, Failure>;
}

export type { PurchaseProvider, SubscriptionProvider };
export type { SynzaErrorCode } from "./api/error.ts";
export { billingTransaction, AcceptanceUnknown } from "./jazz/billingTransaction.ts";
export { MappingConflict } from "./catalog/selection.ts";
export type { Price } from "./catalog/declarations.ts";
export type { CatalogProvider, OnReady, PublicationTarget } from "./catalog/publication.ts";
export type { BillingChoice } from "./catalog/versions.ts";
export type { CheckoutDestinations } from "./api/destinations.ts";
export { acceptPayment } from "./purchase/acceptance.ts";
export { purchaseTerms, type PurchaseTerms } from "./purchase/terms.ts";
export type { StartTerms } from "./subscription/occupancy.ts";
export {
  completePaidStart,
  paidStartSelection,
  StaleObservation,
} from "./subscription/completion.ts";
