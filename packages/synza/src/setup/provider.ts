/* Expose transaction-local billing operations and the payment provider contract. */
import type { Effect, Option, Schema } from "effect";
import type { CreateJazzOptions } from "jazz-tools/backend";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import type { CheckoutDestinations } from "#api/destinations.ts";
import type { ServerErrorCode } from "#api/error.ts";
import type { Notify } from "#api/notifications.ts";
import type { Price } from "#catalog/prices.ts";
import type { CatalogProvider } from "#catalog/publication.ts";
import type { Catalog } from "#catalog/versions.ts";
import type { InvoiceSummary } from "#invoice/list.ts";
import type { app, SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { PaymentMethodSummary } from "#payment-method/list.ts";
import type { PurchaseProvider } from "#purchase/operations.ts";
import type { ReplacementTerms } from "#subscription/activation.ts";
import type { SubscribeResult } from "#subscription/api.ts";
import type { Observations } from "#subscription/read.ts";

export interface PaymentAction {
  readonly type: string;
}
export { isStripeAuthenticationAction, type StripeAuthenticationAction } from "#api/actions.ts";
type Failure = { readonly _tag: string };
export type { CoreFailureTag } from "#api/failure.ts";

export interface PaymentProvider<Action extends PaymentAction, E extends Failure = Failure> {
  readonly actionSchema: Schema.Schema<Action>;
  readonly app: typeof app;
  readonly permissions: CreateJazzOptions["permissions"];
  readonly destination: string;
  readonly validatePrice: (planId: string, price: Price) => void;
  readonly connect: (
    db: JazzDb,
    tables: typeof app,
    catalog: Catalog,
    notifyAcceptedOnDefect?: (customerId: string) => Effect.Effect<void>,
  ) => ProviderOperations<Action, E>;
  readonly errorCode: (error: unknown) => ServerErrorCode | undefined;
}

interface ProviderOperations<Action extends PaymentAction, E extends Failure> {
  readonly catalog: CatalogProvider;
  readonly customer: CustomerProvider<E>;
  readonly invoices: (
    tx: JazzTransaction,
    customerId: string,
    limit: number,
    offset: number,
  ) => Effect.Effect<{ readonly data: ReadonlyArray<InvoiceSummary>; readonly total: number }, E>;
  readonly paymentMethods: (
    tx: JazzTransaction,
    customerId: string,
  ) => Effect.Effect<ReadonlyArray<PaymentMethodSummary>, E>;
  readonly purchase: PurchaseProvider<Action, E>;
  readonly subscription: SubscriptionProvider<Action, E>;
  readonly webhook: (request: Request, notify: Notify) => Effect.Effect<void, E>;
}

type SelectionOutcome<Action> =
  | SubscribeResult<Action>
  | { readonly status: "unknown" }
  | { readonly status: "closed" }
  | { readonly status: "payment_required" }
  | {
      readonly status: "open";
      readonly paymentUrl: string | null;
      readonly destinations: CheckoutDestinations | null;
    };

type PaidSelection<Action, E> = Effect.Effect<
  { readonly outcome: SelectionOutcome<Action>; readonly changed: string | undefined },
  E
>;

export interface Agreement {
  readonly assignmentId: string;
  readonly customerId: string;
  readonly interval: string | null;
  readonly intervalCount: number | null;
  readonly cutoff: number | undefined;
  readonly replacementId: string | undefined;
  readonly selection: {
    readonly current: { readonly id: string; readonly phase: "pending" | "scheduled" } | undefined;
    readonly requested: { readonly id: string; readonly planId: string } | undefined;
  };
}

type Renewal<E> = Effect.Effect<RenewalEvidence | { changed: string; failure: E }, E>;

export type ChangeSource = Agreement & { readonly priceId: string | undefined };
export type { ReplacementTerms };

export type StartRoute =
  | { readonly route: "direct" }
  | { readonly route: "checkout"; readonly destinations: CheckoutDestinations };

export interface ReservedStart {
  readonly selectionId: string;
  readonly owner: CustomerAssociation;
  readonly priceId: string;
  readonly route: StartRoute;
}

export interface SubscriptionProvider<Action = PaymentAction, E extends Failure = Failure> {
  readonly upgrade: (
    source: ChangeSource,
    target: ReplacementTerms & { timing: "immediate" },
  ) => PaidSelection<Action, E>;
  readonly scheduleChange: (
    source: ChangeSource,
    target: ReplacementTerms & { timing: "periodEnd" },
  ) => PaidSelection<Action, E>;
  readonly continueChange: (
    assignmentId: string,
    customerId: string,
    selectionId: string,
    timing: ReplacementTerms["timing"],
  ) => PaidSelection<Action, E>;
  readonly cancel: (agreement: Agreement) => Renewal<E>;
  readonly resume: (agreement: Agreement) => Renewal<E>;
  readonly withdraw: (agreement: Agreement, timing: ReplacementTerms["timing"]) => Renewal<E>;
  readonly hasPendingMutation: (
    tx: JazzTransaction,
    assignmentId: string,
    customerId: string,
  ) => Effect.Effect<boolean, E>;
  readonly canStartDirect: (customer: string) => Effect.Effect<boolean, E>;
  readonly supportsCurrency: (currency: string, existing: string) => boolean;
  readonly bindStart: (tx: JazzTransaction, start: ReservedStart) => Effect.Effect<void, E>;
  readonly start: (start: ReservedStart) => PaidSelection<Action, E>;
  readonly continueStart: (selectionId: string, customerId: string) => PaidSelection<Action, E>;
  readonly observations: Observations<E>;
}
export interface RenewalEvidence {
  readonly sourcePriceId?: string | undefined;
  readonly changed: string | undefined;
  readonly outcome: "end" | "clear" | "terminated" | "unknown" | "refused";
}
export {
  checkRenewalIdentity,
  reserveEndSelection,
  acceptConfirmedEnd,
  closePendingSelection,
  confirmRenewalSelection,
  acceptLifecycle,
  acceptStart,
  reserveReplacement,
  acceptTermination,
  assessEligibility,
} from "#subscription/activation.ts";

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

export interface CustomerProvider<E extends Failure = Failure> extends CustomerDeletion<E> {
  readonly associate: (customer: SynzaCustomer) => Effect.Effect<CustomerAssociation, E>;
  readonly sync: (customer: SynzaCustomer) => Effect.Effect<void, E>;
}

export type { PurchaseProvider, PaymentRoute } from "#purchase/operations.ts";
export type { ServerErrorCode as SynzaErrorCode } from "#api/error.ts";
export type { Notify } from "#api/notifications.ts";
export { billingTransaction, AcceptanceUnknown } from "#jazz/billingTransaction.ts";
export type { BillingReads } from "#jazz/billingTransaction.ts";
export { MappingConflict } from "#catalog/mappings.ts";
export { isPriceList } from "#catalog/prices.ts";
export { InvalidCatalog } from "#catalog/declarations.ts";
export type { PriceMapping } from "#catalog/mappings.ts";
export type { Price } from "#catalog/prices.ts";
export { publicationFailure, publicationChoices } from "#catalog/publication.ts";
export type {
  CatalogProvider,
  ChoiceResult,
  PaidOffer,
  PublicationError,
} from "#catalog/publication.ts";
export type { BillingChoice } from "#catalog/prices.ts";
export type { Catalog } from "#catalog/versions.ts";
export type { CheckoutDestinations } from "#api/destinations.ts";
export {
  acceptProviderPayment as acceptPayment,
  type PaymentState,
  type Payment,
} from "#purchase/acceptance.ts";
export { purchaseTerms, readPurchaseReservation, type PurchaseTerms } from "#purchase/terms.ts";
export { PaymentRequired } from "#purchase/contracts.ts";
