// Legacy classifier contract. Private operation tags must not pass through this facade.
export function billingStorageErrorCode(error: {
  readonly _tag: unknown;
  readonly operation?: unknown;
  readonly code?: unknown;
}) {
  if (error._tag === "JazzWriteRejected") {
    return error.code === "serialization_conflict" || error.code === "transaction_conflict"
      ? "CONFLICT"
      : "INTERNAL_ERROR";
  }
  return error.operation === "serializableTransaction" ? "OUTCOME_UNKNOWN" : "SERVICE_UNAVAILABLE";
}
