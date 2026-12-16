/* Translate internal failures at the server boundary without exposing provider data. */
import { Predicate, Redacted } from "effect";

// @lat: [[billingApi#Shared errors]]
const errors = {
  INVALID_INPUT: [400, "Invalid billing input."],
  UNAUTHENTICATED: [401, "Authentication required."],
  PAYMENT_REQUIRED: [402, "Payment required."],
  FORBIDDEN: [403, "Billing action denied."],
  NOT_FOUND: [404, "Billing resource not found."],
  METHOD_NOT_ALLOWED: [405, "Method not allowed."],
  CONFLICT: [409, "Conflicting billing state."],
  UNSUPPORTED_MEDIA_TYPE: [415, "Expected a JSON body."],
  INTERNAL_ERROR: [500, "Billing could not complete the request."],
  SERVICE_UNAVAILABLE: [503, "Billing is unavailable."],
  OUTCOME_UNKNOWN: [503, "Billing could not confirm the outcome."],
} as const;
export type SynzaErrorCode = keyof typeof errors;

export class SynzaError extends Error {
  readonly code: SynzaErrorCode;
  readonly status: number;
  constructor(code: SynzaErrorCode) {
    const [status, message] = errors[code];
    super(message);
    this.name = "SynzaError";
    this.code = code;
    this.status = status;
  }
}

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
    case "InvalidBillingCycle":
    case "InvalidCustomerInput":
    case "InvalidMetadata":
    case "InvalidDestination":
    case "InvalidFreeSelection":
    case "InvalidSelection":
    case "InvalidUsageInput":
    case "InvalidPurchaseInput":
    case "MissingCheckoutDestinations":
      return "INVALID_INPUT";
    case "ReturnOriginDenied":
      return "FORBIDDEN";
    case "PaymentRequired":
      return "PAYMENT_REQUIRED";
    case "MissingCustomer":
    case "PurchaseResourceNotFound":
    case "UnavailablePlan":
    case "UnknownFeature":
      return "NOT_FOUND";
    case "PurchaseContinuationFailed":
      if (Predicate.hasProperty(error, "cause") && Redacted.isRedacted(error.cause))
        return errorCode(Redacted.value(error.cause), providerCode);
      return "INTERNAL_ERROR";
    case "PurchaseOutcomeUnknown":
    case "UncertainSave":
    case "AcceptanceUnknown":
    case "PaymentAcceptanceUnknown":
    case "StartAcceptanceUnknown":
      return "OUTCOME_UNKNOWN";
    case "JazzError":
      return "SERVICE_UNAVAILABLE";
    case "ChangedCustomer":
    case "ChangedStart":
    case "CustomerConflict":
    case "ClosedStart":
    case "StartConflict":
    case "MappingConflict":
    case "StaleObservation":
      return "CONFLICT";
    default:
      return providerCode(error) ?? "INTERNAL_ERROR";
  }
}
