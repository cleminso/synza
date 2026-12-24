/* Translate internal failures at the server boundary without exposing provider data. */
import { Data, Predicate, Redacted } from "effect";
import type { Brand } from "effect";

import { isServerCode, SynzaError } from "./error.ts";
import type { ServerErrorCode } from "./error.ts";

// @lat: [[boundaries#Failures and diagnostics]]
const codes = {
  InvalidCustomerInput: "INVALID_INPUT",
  InvalidDestination: "INVALID_INPUT",
  InvalidUsageInput: "INVALID_INPUT",
  UnknownFeature: "INVALID_INPUT",
  InvalidFinancialPage: "INVALID_INPUT",
  InvalidPurchaseInput: "INVALID_INPUT",
  InvalidSubscriptionInput: "INVALID_INPUT",
  SubscriptionConflict: "CONFLICT",
  InvalidOfferSelection: "INVALID_INPUT",
  ReturnOriginDenied: "FORBIDDEN",
  PaymentRequired: "PAYMENT_REQUIRED",
  MissingCustomer: "NOT_FOUND",
  MissingSubscription: "NOT_FOUND",
  SubscriptionUnknown: "OUTCOME_UNKNOWN",
  OfferUnavailable: "NOT_FOUND",
  PurchaseResourceNotFound: "NOT_FOUND",
  PurchaseOutcomeUnknown: "OUTCOME_UNKNOWN",
  UncertainSave: "OUTCOME_UNKNOWN",
  AcceptanceUnknown: "OUTCOME_UNKNOWN",
  JazzError: "SERVICE_UNAVAILABLE",
  ChangedCustomer: "CONFLICT",
  PurchaseConflict: "CONFLICT",
  CustomerConflict: "CONFLICT",
  FeatureConflict: "CONFLICT",
  CycleConflict: "CONFLICT",
  MappingConflict: "CONFLICT",
  PriceReferenceConflict: "CONFLICT",
  // A confirmed rejection is not a lost authority verdict.
  JazzWriteRejected: "INTERNAL_ERROR",
  PublicationUnknown: "OUTCOME_UNKNOWN",
  ResourceInvalid: "INVALID_INPUT",
  SchemaError: "INTERNAL_ERROR",
  InvalidAllowancePeriod: "INTERNAL_ERROR",
  InvalidGrant: "INTERNAL_ERROR",
  InvalidEntitlementSource: "INTERNAL_ERROR",
  InvalidEntitlementAccounting: "INTERNAL_ERROR",
  InvalidPurchase: "INTERNAL_ERROR",
  InvalidPlanPrices: "INTERNAL_ERROR",
  InvalidSubscription: "INTERNAL_ERROR",
} as const satisfies Record<string, ServerErrorCode>;

export type CoreFailureTag =
  | keyof typeof codes
  | "PurchaseContinuationFailed"
  | "CatalogSyncFailed";

// A plain { _tag: string } absorbs Core errors when TypeScript infers generator unions.
export type ProviderFailure = { readonly _tag: string } & Brand.Brand<"ProviderFailure">;

export type ClassifiedFailure =
  | SynzaError
  | ProviderFailure
  | { readonly _tag: keyof typeof codes }
  | {
      readonly _tag: "PurchaseContinuationFailed" | "CatalogSyncFailed";
      readonly cause: Redacted.Redacted<ClassifiedFailure>;
    };

function known(tag: unknown): tag is keyof typeof codes {
  return typeof tag === "string" && Object.hasOwn(codes, tag);
}

export function toSynzaError(
  error: unknown,
  providerCode: (error: unknown) => ServerErrorCode | undefined,
): SynzaError {
  if (error instanceof SynzaError && isServerCode(error.code)) return error;
  return failure(errorCode(error, providerCode), error);
}

// @lat: [[boundaries#Failures and diagnostics]]
export function failure(code: ServerErrorCode, cause: unknown): SynzaError {
  return Object.defineProperty(new SynzaError(code), "cause", { value: Redacted.make(cause) });
}

function errorCode(
  error: unknown,
  providerCode: (error: unknown) => ServerErrorCode | undefined,
): ServerErrorCode {
  if (error instanceof SynzaError) return isServerCode(error.code) ? error.code : "INTERNAL_ERROR";
  if (!Predicate.hasProperty(error, "_tag")) return "INTERNAL_ERROR";
  if (error._tag === "PurchaseContinuationFailed" || error._tag === "CatalogSyncFailed") {
    if (Predicate.hasProperty(error, "cause") && Redacted.isRedacted(error.cause))
      return errorCode(Redacted.value(error.cause), providerCode);
    return "INTERNAL_ERROR";
  }
  return known(error._tag) ? codes[error._tag] : (providerCode(error) ?? "INTERNAL_ERROR");
}

export class PaymentRequired extends Data.TaggedError("PaymentRequired")<{ purchaseId?: string }> {}
