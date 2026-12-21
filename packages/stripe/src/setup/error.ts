/* Map Stripe integration failures to safe billing codes without exposing provider responses. */
import { Predicate } from "effect";

import type { SynzaErrorCode } from "synza/provider";

export function errorCode(error: unknown): SynzaErrorCode | undefined {
  if (!Predicate.hasProperty(error, "_tag")) return;
  switch (error._tag) {
    case "InvalidMetadata":
    case "InvalidWebhookPayload":
    case "InvalidPaymentTotal":
    case "InvalidWebhookSignature":
      return "INVALID_INPUT";
    case "PaymentDispatchUnknown":
    case "SubscriptionUnresolved":
    case "StaleObservation":
    case "PaymentMismatch":
    case "PaymentNotLocated":
    case "PaymentMatchUnresolved":
    case "StripeCustomerOutcomeUnknown":
    case "WebhookAcceptanceUnknown":
      return "OUTCOME_UNKNOWN";
    case "StripeReadFailed":
      return "SERVICE_UNAVAILABLE";
    case "CustomerMappingConflict":
    case "InvoiceOwnerConflict":
    case "PaymentMethodConflict":
    case "PaymentReferenceConflict":
    case "PurchaseCustomerMappingConflict":
      return "CONFLICT";
  }
}
