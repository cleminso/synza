import type { Effect } from "effect";

import { billingOperationError } from "#errors/operation.ts";
import { publicBillingError } from "#errors/public.ts";
import type { SynzaError } from "#errors/synzaError.ts";
import { CompletionConflict, CompletionEvidenceInvalid } from "#subscriptions/complete.ts";
import { executeSubscription } from "#subscriptions/select.ts";
import type { PurchaseInput, SubscribeResult } from "#subscriptions/selection.ts";

// @lat: [[application#Compatibility and replacement]]
// Foreign integration failures retain their historical direct-entry projection.
// This compatibility rule is never used to classify internal recovery or retries.
function compatibleFailure(error: unknown): SynzaError {
  return error instanceof CompletionConflict || error instanceof CompletionEvidenceInvalid
    ? publicBillingError(error)
    : billingOperationError(error);
}

export function subscribe<E>(
  options: Parameters<typeof executeSubscription<E>>[0],
  input: PurchaseInput,
): Effect.Effect<SubscribeResult, SynzaError> {
  return executeSubscription(options, input, compatibleFailure);
}
