import { Predicate } from "effect";
import { billingStorageErrorCode } from "./billingStorageError.ts";
import { CustomerError } from "../customer/customer.ts";
import { PurchaseError } from "../subscription/purchase.model.ts";
import { SynzaError } from "./synzaError.ts";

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
