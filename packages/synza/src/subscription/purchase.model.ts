import { Data } from "effect";
import {
  approveReturnDestination,
  resolveReturnDestination,
} from "../billing/returnDestination.model.ts";
import { SynzaError } from "../error/synzaError.ts";

export class PurchaseError extends Data.TaggedError("PurchaseError")<{
  readonly code:
    | "INVALID_INPUT"
    | "NOT_FOUND"
    | "FORBIDDEN"
    | "CONFLICT"
    | "OUTCOME_UNKNOWN"
    | "INTERNAL_ERROR"
    | "SERVICE_UNAVAILABLE";
  readonly message: string;
}> {}

export type PurchaseInput = {
  readonly customerId: string;
  readonly planId: string;
  readonly requestKey?: string | undefined;
  readonly successUrl: string;
  readonly cancelUrl: string;
};

// @lat: [[billingApi#Billing interaction results]]
export type SubscribeResult = {
  readonly status: "accepted" | "scheduled" | "interaction_required" | "pending";
  readonly paymentUrl: string | null;
  readonly requiredAction?:
    | { readonly type: string; readonly paymentIntentId?: string | undefined }
    | null
    | undefined;
  readonly invoice?:
    | {
        readonly currency: string;
        readonly hostedUrl: string | null;
        readonly providerInvoiceId: string;
        readonly status: string | null;
        readonly totalAmount: number;
      }
    | undefined;
};

// Preserve the existing purchase failure type while sharing destination policy.
function purchaseDestinations<A>(resolve: () => A): A {
  try {
    return resolve();
  } catch (error) {
    if (
      error instanceof SynzaError &&
      (error.code === "INVALID_INPUT" || error.code === "FORBIDDEN")
    ) {
      throw new PurchaseError({ code: error.code, message: error.message });
    }
    throw error;
  }
}

/** Policy is immutable request data, not a host callback repeated by transaction retries. */
export function captureDestinations(
  input: Pick<PurchaseInput, "successUrl" | "cancelUrl">,
  returnUrlBase: string | undefined,
  approvedReturnOrigins: readonly string[],
) {
  return purchaseDestinations(() => {
    const base =
      returnUrlBase === undefined
        ? undefined
        : approveReturnDestination(returnUrlBase, approvedReturnOrigins);
    return resolveDestinations(input, base, approvedReturnOrigins);
  });
}

// @lat: [[billingApi#Return destinations]]
// Replay authorizes resolved destinations. An unused captured base is not a destination.
export function resolveDestinations(
  input: Pick<PurchaseInput, "successUrl" | "cancelUrl">,
  returnUrlBase: string | undefined,
  approvedReturnOrigins: readonly string[],
) {
  return purchaseDestinations(() => ({
    ...(returnUrlBase === undefined ? {} : { returnUrlBase }),
    successUrl: resolveReturnDestination(input.successUrl, returnUrlBase, approvedReturnOrigins),
    cancelUrl: resolveReturnDestination(input.cancelUrl, returnUrlBase, approvedReturnOrigins),
  }));
}
