/* Translate internal failures at the server boundary without exposing provider data. */
import { Predicate, Redacted } from "effect";

import { SynzaError } from "./publicError.ts";
import type { SynzaErrorCode } from "./publicError.ts";

export function toSynzaError(
  error: unknown,
  providerCode: (error: unknown) => SynzaErrorCode | undefined,
): SynzaError {
  if (error instanceof SynzaError) return error;
  return failure(errorCode(error, providerCode), error);
}

// @lat: [[boundaries#Failures and diagnostics]]
export function failure(code: SynzaErrorCode, cause: unknown): SynzaError {
  return Object.defineProperty(new SynzaError(code), "cause", { value: Redacted.make(cause) });
}

function errorCode(
  error: unknown,
  providerCode: (error: unknown) => SynzaErrorCode | undefined,
): SynzaErrorCode {
  if (error instanceof SynzaError) return error.code;
  if (!Predicate.hasProperty(error, "_tag")) return "INTERNAL_ERROR";
  switch (error._tag) {
    case "InvalidCustomerInput":
    case "InvalidDestination":
    case "InvalidUsageInput":
    case "UnknownFeature":
    case "InvalidFinancialPage":
    case "InvalidPurchaseInput":
      return "INVALID_INPUT";
    case "ReturnOriginDenied":
      return "FORBIDDEN";
    case "PaymentRequired":
      return "PAYMENT_REQUIRED";
    case "MissingCustomer":
    case "PurchaseResourceNotFound":
      return "NOT_FOUND";
    case "PurchaseContinuationFailed":
      if (Predicate.hasProperty(error, "cause") && Redacted.isRedacted(error.cause))
        return errorCode(Redacted.value(error.cause), providerCode);
      return "INTERNAL_ERROR";
    case "PurchaseOutcomeUnknown":
    case "UnresolvedSubscription":
    case "UncertainSave":
    case "AcceptanceUnknown":
      return "OUTCOME_UNKNOWN";
    case "JazzError":
      return "SERVICE_UNAVAILABLE";
    case "ChangedCustomer":
    case "SubscriptionConflict":
    case "PurchaseConflict":
    case "CustomerConflict":
    case "FeatureConflict":
    case "MappingConflict":
      return "CONFLICT";
    default:
      return providerCode(error) ?? "INTERNAL_ERROR";
  }
}
