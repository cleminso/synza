import { Data } from "effect";

import { resolveReturnDestination } from "#billing/returnDestinations.ts";
import { SynzaError } from "#errors/synzaError.ts";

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

// @lat: [[billingApi#Return destinations]]
// Authorize actual invocation destinations, not an unused frontend base.
export function resolveDestinations(
  input: Pick<PurchaseInput, "successUrl" | "cancelUrl">,
  returnUrlBase: string | undefined,
  approvedReturnOrigins: readonly string[],
) {
  return purchaseDestinations(() => ({
    successUrl: resolveReturnDestination(input.successUrl, returnUrlBase, approvedReturnOrigins),
    cancelUrl: resolveReturnDestination(input.cancelUrl, returnUrlBase, approvedReturnOrigins),
  }));
}

type PurchaseTerms = {
  readonly planId: string;
  readonly amountMinor: bigint | null;
  readonly currency: string | null;
  readonly billingInterval: string | null;
};

// @lat: [[subscriptions#Plan selection]]
// Compare prices within one currency. Settlement and applied terms are separate claims.
export function selectPaidPurchaseTransition(
  source: PurchaseTerms,
  target: PurchaseTerms,
  resume: boolean,
  capturedTiming?: "immediate" | "periodEnd" | null,
): "resume" | "free" | "schedule" | "upgrade" | "crossCurrency" | undefined {
  if (source.amountMinor === null) return;
  if (resume) return "resume";
  if (target.amountMinor === null) return "free";
  if (source.currency !== target.currency) {
    return capturedTiming == null && source.planId !== target.planId ? "crossCurrency" : undefined;
  }
  if (capturedTiming === "periodEnd") return "schedule";
  // @lat: [[purchases#Identity and captured intent]]
  // Captured timing survives policy changes. Legacy unmarked same-interval work
  // cannot be reinterpreted as a newly admitted upgrade.
  if (target.amountMinor > source.amountMinor) {
    if (capturedTiming === null)
      return source.billingInterval === target.billingInterval ? undefined : "schedule";
    return "upgrade";
  }
  if (capturedTiming === "immediate") return;
  return "schedule";
}
