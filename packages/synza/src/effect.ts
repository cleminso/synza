/* Acquire the billing application in the host's Effect scope. */
export {
  createScopedSynza as createSynza,
  type EffectBilling as Billing,
} from "./setup/createSynza.ts";
export { SynzaError } from "./api/error.ts";
export type {
  SynzaErrorCode,
  SynzaOptions,
  CatalogPreview,
  PublicationResult,
  PurchaseResult,
  PurchaseSummary,
  PurchaseList,
  SubscribeResult,
  PaymentAction,
  PaymentProvider,
  CustomerSummary,
  SubscriptionSummary,
  EntitlementSummary,
} from "./index.ts";
