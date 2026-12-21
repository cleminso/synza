/* Acquire the billing application in the host's Effect scope. */
export {
  createScopedSynza as createSynza,
  type EffectBilling as Billing,
} from "./setup/createSynza.ts";
export { SynzaError } from "./api/publicError.ts";
export type {
  SynzaErrorCode,
  SynzaOptions,
  CatalogPreview,
  PublicationResult,
  PurchaseResult,
  PurchaseSummary,
  PurchaseList,
  FinancialPage,
  InvoiceList,
  InvoiceSummary,
  PaymentMethodList,
  PaymentMethodSummary,
  PaymentAction,
  PaymentProvider,
  Customer,
  CustomerSummary,
  SubscriptionSummary,
  SubscribeResult,
  EntitlementSummary,
} from "./index.ts";
