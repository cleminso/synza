import { Cause, Effect } from "effect";
import { JazzError, JazzWriteRejected } from "jazz-tools/effect";

import { CustomerError } from "#customers/profile.ts";
import { SynzaError } from "#errors/synzaError.ts";
import { CompletionConflict, CompletionEvidenceInvalid } from "#subscriptions/complete.ts";
import { PurchaseError } from "#subscriptions/selection.ts";

const diagnosticCodes = new Set([
  "SERVICE_UNAVAILABLE",
  "OUTCOME_UNKNOWN",
  "CONFLICT",
  "INVALID_INPUT",
  "INTERNAL_ERROR",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "METHOD_NOT_ALLOWED",
  "UNSUPPORTED_MEDIA_TYPE",
]);

// @lat: [[application#Errors and recovery]]
// Private tags are not evidence of a storage failure. Operation owners project
// their narrow failure union after recovery; this fallback reveals no native details.
export function publicError(error: unknown, message = "The billing operation failed."): SynzaError {
  return error instanceof SynzaError ? error : new SynzaError({ code: "INTERNAL_ERROR", message });
}

// @lat: [[application#Errors and recovery]]
// This is a public execution projection, not a recovery classifier. In particular,
// it does not authorize replay, database retries, or provider resends.
export function publicBillingError(error: unknown): SynzaError {
  if (error instanceof SynzaError) return error;
  if (error instanceof CustomerError || error instanceof PurchaseError)
    return new SynzaError(error);
  if (error instanceof CompletionEvidenceInvalid) {
    return new SynzaError({
      code: "OUTCOME_UNKNOWN",
      message: "The billing evidence did not confirm the subscription change.",
    });
  }
  if (error instanceof CompletionConflict) {
    return new SynzaError({
      code: "CONFLICT",
      message: "The subscription changed before completion could be accepted.",
    });
  }
  if (error instanceof JazzWriteRejected) {
    return new SynzaError({
      code:
        error.code === "serialization_conflict" || error.code === "transaction_conflict"
          ? "CONFLICT"
          : "INTERNAL_ERROR",
      message: "The billing store did not confirm the subscription change.",
    });
  }
  if (error instanceof JazzError) {
    return new SynzaError({
      code:
        error.operation === "serializableTransaction" ? "OUTCOME_UNKNOWN" : "SERVICE_UNAVAILABLE",
      message: "The billing store did not confirm the subscription change.",
    });
  }
  return publicError(error, "The subscription operation failed.");
}

export function safeCauseReasons<E>(cause: Cause.Cause<E>) {
  return cause.reasons.map((reason) => {
    const error = reason._tag === "Fail" ? reason.error : undefined;
    return error instanceof SynzaError && diagnosticCodes.has(error.code)
      ? { kind: reason._tag, code: error.code }
      : { kind: reason._tag };
  });
}

// Do not attach the Cause itself: logger serialization can expose SDK payloads,
// request bodies, stacks, and credentials.
export const observePublicCause = <E>(cause: Cause.Cause<E>) =>
  Effect.logError("Billing execution failed.", { reasons: safeCauseReasons(cause) });
