/* Expose transaction-local billing operations and the payment provider contract. */
import type { Effect, Option, Schema } from "effect";
import type { CreateJazzOptions } from "jazz-tools/backend";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import type { SynzaErrorCode } from "./api/publicError.ts";
import type { Price } from "./catalog/declarations.ts";
import type { CatalogProvider } from "./catalog/publication.ts";
import type { InvoiceSummary } from "./invoice/list.ts";
import type { app, SynzaCustomer } from "./jazz/bindings/jazz.generated.ts";
import type { Notify } from "./notifications.ts";
import type { PaymentMethodSummary } from "./payment-method/list.ts";
import type { PurchaseProvider } from "./purchase/operations.ts";

export interface PaymentAction {
  readonly type: string;
}
type Failure = { readonly _tag: string };

export interface PaymentProvider<Action extends PaymentAction> {
  readonly actionSchema: Schema.Schema<Action>;
  readonly app: typeof app;
  readonly permissions: CreateJazzOptions["permissions"];
  readonly destination: string;
  readonly validatePrice: (planId: string, price: Price) => void;
  readonly connect: (db: JazzDb, tables: typeof app, notify: Notify) => ProviderOperations<Action>;
  readonly errorCode: (error: unknown) => SynzaErrorCode | undefined;
}

interface ProviderOperations<Action extends PaymentAction> {
  readonly catalog: CatalogProvider;
  readonly customer: CustomerProvider;
  readonly invoices: (
    tx: JazzTransaction,
    customerId: string,
    limit: number,
    offset: number,
  ) => Effect.Effect<
    { readonly data: ReadonlyArray<InvoiceSummary>; readonly total: number },
    Failure
  >;
  readonly paymentMethods: (
    tx: JazzTransaction,
    customerId: string,
  ) => Effect.Effect<ReadonlyArray<PaymentMethodSummary>, Failure>;
  readonly purchase: PurchaseProvider<Action, Failure>;
  readonly webhook: (request: Request) => Effect.Effect<void, Failure>;
}

export interface CustomerAssociation {
  readonly mappingId: string;
  readonly providerId: string;
}

export interface CustomerDeletion<E> {
  readonly readAssociation: (
    tx: JazzTransaction,
    customerId: string,
  ) => Effect.Effect<Option.Option<CustomerAssociation>, E>;
  readonly deleteRemote: (providerId: string) => Effect.Effect<void, E>;
  readonly removeRecords: (
    tx: JazzTransaction,
    customerId: string,
    association: Option.Option<CustomerAssociation>,
    purchaseIds: readonly string[],
  ) => Effect.Effect<void, E>;
}

export interface CustomerProvider extends CustomerDeletion<Failure> {
  readonly sync: (customer: SynzaCustomer) => Effect.Effect<void, Failure>;
}

export type { PurchaseProvider, PaymentRoute } from "./purchase/operations.ts";
export type { SynzaErrorCode } from "./api/publicError.ts";
export type { Notify } from "./notifications.ts";
export { billingTransaction, AcceptanceUnknown } from "./jazz/billingTransaction.ts";
export type { BillingReads } from "./jazz/billingTransaction.ts";
export { MappingConflict, missingChoices } from "./catalog/selection.ts";
export { InvalidCatalog, isPriceList } from "./catalog/declarations.ts";
export type { PriceMapping } from "./catalog/selection.ts";
export type { Price } from "./catalog/declarations.ts";
export type {
  CatalogProvider,
  PublicationTarget,
  PublicationError,
} from "./catalog/publication.ts";
export type { BillingChoice } from "./catalog/versions.ts";
export type { CheckoutDestinations } from "./api/destinations.ts";
export { acceptPayment } from "./purchase/acceptance.ts";
export { purchaseTerms, type PurchaseTerms } from "./purchase/terms.ts";
export { PaymentRequired } from "./purchase/errors.ts";
