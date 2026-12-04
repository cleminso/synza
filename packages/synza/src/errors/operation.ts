import { Predicate } from "effect";

import { CustomerError } from "#customers/profile.ts";
import { SynzaError } from "#errors/synzaError.ts";
import { PurchaseError } from "#subscriptions/selection.ts";

import { billingStorageErrorCode } from "./storage.ts";

export { billingStorageErrorCode };

// @lat: [[billingApi#Shared errors]]
export function billingOperationError(error: unknown): SynzaError {
  if (error instanceof SynzaError) return error;
  if (error instanceof PurchaseError || error instanceof CustomerError)
    return new SynzaError(error);
  if (typeof error === "object" && Predicate.hasProperty(error, "_tag")) {
    return new SynzaError({
      code: billingStorageErrorCode(error),
      message: "The billing store did not confirm the subscription change.",
    });
  }
  return new SynzaError({ code: "INTERNAL_ERROR", message: "The subscription operation failed." });
}
