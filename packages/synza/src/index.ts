/* Expose the Promise billing application and its public contracts. */
export { createSynza, type Billing } from "./setup/createSynza.ts";
export { feature, plan, validatePlans, type Plan } from "#catalog/declarations.ts";
export type { CatalogPreview } from "#catalog/publication.ts";
export { SynzaError, type SynzaErrorCode } from "./api/error.ts";
export type { SynzaOptions } from "./setup/options.ts";
export type { BillingEvent } from "./api/notifications.ts";
export type {
  Activity,
  ActivityCursor,
  ActivityInput,
  ActivityKind,
  ActivityPage,
  ActivityScope,
} from "#activity/read.ts";
export type { PaymentAction, PaymentProvider } from "./setup/provider.ts";
export type { PurchaseResult } from "./purchase/contracts.ts";
export type { CancelResult, ResumeResult, SubscribeResult } from "#subscription/contracts.ts";
export type { PurchaseSummary, PurchaseList } from "./purchase/read.ts";
export type { Customer, CustomerSummary } from "#customer/read.ts";
export type { SubscriptionSummary } from "#customer/subscriptions.ts";
export type { InvoiceList, InvoiceSummary } from "#invoice/list.ts";
export type { PaymentMethodList, PaymentMethodSummary } from "#payment-method/list.ts";
export type { FinancialPage } from "#api/pagination.ts";
export type { EntitlementSummary } from "#entitlement/allocations.ts";
