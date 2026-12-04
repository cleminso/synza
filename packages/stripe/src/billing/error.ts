import { JazzError, JazzWriteRejected } from "jazz-tools/effect";

import { CustomerError } from "synza/customer";
import { billingStorageErrorCode, SynzaError } from "synza/error";
import { PurchaseError } from "synza/subscription";

// Preserve the public projection. A private tag alone is not storage evidence.
export function financialOperationError(error: unknown): SynzaError {
  if (error instanceof SynzaError) return error;
  if (error instanceof CustomerError || error instanceof PurchaseError)
    return new SynzaError(error);
  if (error instanceof JazzError || error instanceof JazzWriteRejected)
    return new SynzaError({
      code: billingStorageErrorCode(error),
      message: "The billing store did not confirm the subscription change.",
    });
  return new SynzaError({ code: "INTERNAL_ERROR", message: "The subscription operation failed." });
}
