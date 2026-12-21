/* Expose the Promise billing application and its public contracts. */
export { createSynza, type Billing } from "./setup/createSynza.ts";
export type { CatalogPreview, PublicationResult } from "#catalog/publication.ts";
export { SynzaError, type SynzaErrorCode } from "./api/error.ts";
export type { SynzaOptions } from "./setup/options.ts";
export type { PaymentAction, PaymentProvider } from "./setup/provider.ts";
export type { PurchaseSummary, PurchaseList } from "./purchase/operations.ts";
export type { PurchaseResult } from "./purchase/response.ts";
export type { Customer, CustomerSummary } from "#customer/read.ts";
export type { SubscriptionSummary } from "#subscription/read.ts";
export type { SubscribeResult } from "#subscription/api.ts";
export type { InvoiceList, InvoiceSummary } from "#invoice/list.ts";
export type { PaymentMethodList, PaymentMethodSummary } from "#payment-method/list.ts";
export type { FinancialPage } from "#api/pagination.ts";
export type { EntitlementSummary } from "#entitlement/allocations.ts";
