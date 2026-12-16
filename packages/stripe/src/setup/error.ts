/* Map Stripe integration failures to safe billing codes without exposing provider responses. */
import { Predicate } from "effect";

import type { SynzaErrorCode } from "synza/provider";

export function errorCode(error: unknown): SynzaErrorCode | undefined {
  if (!Predicate.hasProperty(error, "_tag")) return;
  switch (error._tag) {
    case "InvalidWebhookPayload":
    case "InvalidWebhookSignature":
      return "INVALID_INPUT";
    case "PaymentDispatchUnknown":
    case "PaymentNotLocated":
    case "MultiplePaymentMatches":
    case "UnresolvedCheckout":
    case "UnresolvedDirectStart":
    case "StripeCustomerOutcomeUnknown":
    case "CheckoutDispatchUnknown":
    case "DirectDispatchUnknown":
    case "WebhookAcceptanceUnknown":
      return "OUTCOME_UNKNOWN";
    case "DirectLinksFailed":
    case "CheckoutLinkFailed":
    case "PaymentLinksFailed":
      return Predicate.hasProperty(error, "outcome") && error.outcome === "unknown"
        ? "OUTCOME_UNKNOWN"
        : "SERVICE_UNAVAILABLE";
    case "ActiveClaim":
    case "LostClaim":
    case "StripeReadFailed":
      return "SERVICE_UNAVAILABLE";
    case "CustomerMappingConflict":
    case "CurrencyConflict":
    case "StartBindingConflict":
    case "PaymentReferenceConflict":
    case "PurchaseCustomerMappingConflict":
      return "CONFLICT";
  }
}
