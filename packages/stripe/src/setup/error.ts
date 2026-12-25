/* Classify Stripe failures before the integration exposes its open provider interface. */
import { Cause, Effect, Predicate } from "effect";

import type { CoreFailureTag, SynzaErrorCode } from "synza/provider";

// @lat: [[boundaries#Failures and diagnostics]]
/** Keep recovery interruptible and the original failure first for classification. */
export function withPrimaryFailure<E, A, F>(primary: E, recovery: Effect.Effect<A, F>) {
  return recovery.pipe(
    Effect.catch((secondary) =>
      Effect.failCause(Cause.combine(Cause.fail(primary), Cause.fail(secondary))),
    ),
  );
}

// @lat: [[boundaries#Failures and diagnostics]]
const codes = {
  InvalidMetadata: "INVALID_INPUT",
  InvalidWebhookPayload: "INVALID_INPUT",
  InvalidPaymentTotal: "INVALID_INPUT",
  InvalidWebhookSignature: "INVALID_INPUT",
  PaymentDispatchUnknown: "OUTCOME_UNKNOWN",
  StartUnknown: "OUTCOME_UNKNOWN",
  AmbiguousAssignment: "OUTCOME_UNKNOWN",
  PaymentMismatch: "OUTCOME_UNKNOWN",
  PaymentNotLocated: "OUTCOME_UNKNOWN",
  PaymentMatchUnresolved: "OUTCOME_UNKNOWN",
  StripeCustomerOutcomeUnknown: "OUTCOME_UNKNOWN",
  WebhookAcceptanceUnknown: "OUTCOME_UNKNOWN",
  StripeReadFailed: "SERVICE_UNAVAILABLE",
  SetupUnavailable: "SERVICE_UNAVAILABLE",
  PortalUnavailable: "SERVICE_UNAVAILABLE",
  CardUnavailable: "NOT_FOUND",
  CustomerMappingConflict: "CONFLICT",
  InvoiceOwnerConflict: "CONFLICT",
  PaymentMethodConflict: "CONFLICT",
  PaymentReferenceConflict: "CONFLICT",
  PurchaseCustomerMappingConflict: "CONFLICT",
  InvalidReceipt: "INTERNAL_ERROR",
  InvalidStripeResponse: "INTERNAL_ERROR",
  InvalidPurchasePrice: "INTERNAL_ERROR",
  UnhandledWebhook: "INTERNAL_ERROR",
} as const satisfies Record<string, SynzaErrorCode>;

export type StripeFailure = { readonly _tag: CoreFailureTag | keyof typeof codes };

export function errorCode(error: unknown): SynzaErrorCode | undefined {
  if (Predicate.hasProperty(error, "_tag") && known(error._tag)) return codes[error._tag];
}

function known(tag: unknown): tag is keyof typeof codes {
  return typeof tag === "string" && Object.hasOwn(codes, tag);
}
