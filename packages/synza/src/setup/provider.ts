/* Expose transaction-local billing operations and the payment provider contract. */
import type { Effect, Option, Redacted, Schema } from "effect";
import type { CreateJazzOptions } from "jazz-tools/backend";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import type { CheckoutDestinations } from "#api/destinations.ts";
import type { ServerErrorCode } from "#api/error.ts";
import type { Notify } from "#api/notifications.ts";
import type { Price } from "#catalog/prices.ts";
import type { CatalogProvider } from "#catalog/publication.ts";
import type { Catalog } from "#catalog/versions.ts";
import type { Observations } from "#customer/subscriptions.ts";
import type { InvoiceSummary } from "#invoice/list.ts";
import type { app, SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { PaymentMethodSummary } from "#payment-method/list.ts";
import type { PurchaseProvider } from "#purchase/operations.ts";
import type {
  ChangeProvider,
  EndProvider,
  StartProvider,
  UpgradeProvider,
} from "#subscription/contracts.ts";

export interface PaymentAction {
  readonly type: string;
}
export { isStripeAuthenticationAction, type StripeAuthenticationAction } from "#api/actions.ts";
type Failure = { readonly _tag: string };
export type { CoreFailureTag } from "#api/failure.ts";

export interface Diagnostic {
  readonly status: "ok" | "failed" | "unavailable";
  readonly detail?: string;
}

export interface PaymentProvider<Action extends PaymentAction, E extends Failure = Failure> {
  readonly actionSchema: Schema.Schema<Action>;
  readonly app: typeof app;
  readonly permissions: CreateJazzOptions["permissions"];
  readonly destination: string;
  /** Read-only configuration checks. Return only values safe to show to an operator. */
  readonly diagnostics?: (() => Effect.Effect<Readonly<Record<string, Diagnostic>>>) | undefined;
  readonly development?: {
    /** Check the forwarding credential without opening storage or changing endpoints. */
    readonly prepareTestListener?: (
      key: Redacted.Redacted<string>,
    ) => Effect.Effect<
      { readonly events: ReadonlyArray<string>; readonly apiVersion: string },
      { readonly userMessage: string }
    >;
    /** Sign the original test snapshot. The CLI owns local delivery. */
    readonly prepareTestEvent?: (eventId: string) => Effect.Effect<
      Redacted.Redacted<{
        readonly body: string;
        readonly headers: Readonly<Record<string, string>>;
      }>,
      { readonly userMessage: string }
    >;
  };
  readonly validatePrice: (planId: string, price: Price) => void;
  readonly connect: (
    db: JazzDb,
    tables: typeof app,
    catalog: Catalog,
  ) => ProviderOperations<Action, E>;
  readonly errorCode: (error: unknown) => ServerErrorCode | undefined;
}

interface ProviderOperations<Action extends PaymentAction, E extends Failure> {
  readonly catalog: CatalogProvider;
  readonly customer: CustomerProvider<E>;
  readonly invoices: (
    tx: JazzTransaction,
    synzaCustomerId: string,
    limit: number,
    offset: number,
  ) => Effect.Effect<{ readonly data: ReadonlyArray<InvoiceSummary>; readonly total: number }, E>;
  readonly paymentMethods: (
    tx: JazzTransaction,
    synzaCustomerId: string,
    limit: number,
    offset: number,
  ) => Effect.Effect<{ readonly data: PaymentMethodSummary[]; readonly total: number }, E>;
  readonly purchase: PurchaseProvider<Action, E>;
  readonly subscription: SubscriptionOperations<Action, E> & {
    readonly observations: Observations<E>;
  };
  readonly webhook: (request: Request, notify: Notify) => Effect.Effect<void, E>;
}

export interface SubscriptionOperations<Action, E> {
  readonly renew?: EndProvider<E>;
  readonly start?: StartProvider<Action, E>;
  /** Report unresolved execution only. Core owns current-Plan admission. */
  readonly hasConflictingExecution?: (
    tx: JazzTransaction,
    assignmentId: string,
  ) => Effect.Effect<boolean, E>;
  readonly upgrade?: UpgradeProvider<Action, E>;
  readonly scheduleChange?: ChangeProvider<E>;
}

export interface CustomerAssociation {
  readonly mappingId: string;
  readonly providerCustomerId: string;
}

export interface CustomerDeletion<E> {
  readonly readAssociation: (
    tx: JazzTransaction,
    synzaCustomerId: string,
  ) => Effect.Effect<Option.Option<CustomerAssociation>, E>;
  readonly deleteRemote: (providerCustomerId: string) => Effect.Effect<void, E>;
  readonly removeRecords: (
    tx: JazzTransaction,
    synzaCustomerId: string,
    association: Option.Option<CustomerAssociation>,
    purchaseIds: readonly string[],
  ) => Effect.Effect<void, E>;
}

export interface CustomerProvider<E extends Failure = Failure> extends CustomerDeletion<E> {
  readonly openPortal: (providerCustomerId: string, returnUrl: string) => Effect.Effect<string, E>;
  readonly preparePaymentMethod: (
    providerCustomerId: string,
    destinations: CheckoutDestinations,
  ) => Effect.Effect<string, E>;
  readonly setDefaultPaymentMethod: (
    providerCustomerId: string,
    providerPaymentMethodId: string,
  ) => Effect.Effect<void, E>;
  readonly associate: (customer: SynzaCustomer) => Effect.Effect<CustomerAssociation, E>;
  readonly sync: (customer: SynzaCustomer) => Effect.Effect<void, E>;
}

export type { PurchaseProvider, PaymentRoute } from "#purchase/operations.ts";
export type {
  StartProvider,
  PaymentCompletion,
  ReportChange,
  PaymentInteraction,
  UpgradeProvider,
  ChangeProvider,
  NewChange,
  EndRequest,
  EndProvider,
  RenewalResult,
} from "#subscription/contracts.ts";
export {
  resolveTerms,
  resolveChange,
  type Change,
  resolveScheduledChange,
  commercialFields,
  type SubscriptionWithVersion,
  type PricedSubscription,
  type VersionedSubscription,
} from "#subscription/terms.ts";
export type { RecurringPrice } from "#catalog/offers.ts";
export { reserveStart, readStart, acceptStart } from "#subscription/activation.ts";
export { acceptAgreement, independentFacts, type AgreementFacts } from "#subscription/agreement.ts";
export {
  admitEnd,
  reconcileEnd,
  checkpointEnd,
  endAfterUpgrade,
  reserveEnd,
  acceptEnd,
} from "#subscription/renewal.ts";
export {
  reserveChange,
  refuseChange,
  acceptUpgrade,
  acceptChange,
  type ScheduledChange,
  type AdjustmentEvidence,
} from "#subscription/change.ts";
export { SubscriptionConflict, SubscriptionUnknown } from "#subscription/contracts.ts";
export type { ServerErrorCode as SynzaErrorCode } from "#api/error.ts";
export type { Notify, SubscriptionOccurrence } from "#api/notifications.ts";
export { billingTransaction, AcceptanceUnknown } from "#jazz/billingTransaction.ts";
export { countIds } from "#api/pagination.ts";
export type { BillingReads } from "#jazz/billingTransaction.ts";
export { InvalidCatalog } from "#catalog/declarations.ts";
export type { PriceMapping } from "#catalog/mappings.ts";
export type { Price } from "#catalog/prices.ts";
export { preparePlanSync } from "#catalog/publication.ts";
export type { CatalogProvider, PaidOffer } from "#catalog/publication.ts";
export type { BillingChoice } from "#catalog/prices.ts";
export type { Catalog } from "#catalog/versions.ts";
export type { CheckoutDestinations } from "#api/destinations.ts";
export {
  acceptProviderPayment as acceptPayment,
  type PaymentState,
  type Payment,
} from "#purchase/acceptance.ts";
export { purchaseTerms, readPurchaseReservation, type PurchaseTerms } from "#purchase/terms.ts";
export { PaymentRequired } from "#api/failure.ts";
