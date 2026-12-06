import { Data } from "effect";
import type { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { resolveReturnDestination } from "#billing/returnDestinations.ts";
import type { CustomerRow } from "#customers/profile.ts";
import { SynzaError } from "#errors/synzaError.ts";

import type { PurchaseAssignmentFacts, PurchaseVersion } from "./assignments.ts";
import type { PurchaseOperationFacts } from "./purchases.ts";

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
  readonly successUrl?: string | undefined;
  readonly cancelUrl?: string | undefined;
};

export type PurchaseIntent = Pick<PurchaseInput, "planId">;

export type SourceBillingFacts =
  | { readonly kind: "unbound" }
  | {
      readonly kind: "bound";
      readonly future:
        | { readonly kind: "absent" }
        | { readonly kind: "unknown" }
        | { readonly kind: "present"; readonly ownerId: string | undefined };
    };

export type PurchaseSelection = {
  readonly kind: "selection";
  readonly customer: CustomerRow;
  readonly requestKey: string;
  readonly requestedPlanId: string;
  readonly source: PurchaseAssignmentFacts | undefined;
  readonly target: PurchaseVersion;
  readonly sourceVersion: PurchaseVersion | undefined;
  readonly samePlan: boolean;
  readonly noOp: boolean;
};

// @lat: [[provider#Dedicated integrations]]
// Transaction-local methods use the supplied acceptance transaction without provider I/O.
// Continuation runs after acceptance. Core owns occupancy and replay decisions.
export type PurchaseIntegration<E> = {
  readonly hasUnresolvedRequests: (
    tx: JazzTransaction,
    operationId: string,
  ) => Effect.Effect<boolean, E>;
  readonly readSource: (
    tx: JazzTransaction,
    customerId: string,
    source: PurchaseAssignmentFacts,
    reentryOperationId: string | undefined,
  ) => Effect.Effect<SourceBillingFacts, E>;
  readonly checkSupport: (
    transition: ReturnType<typeof selectPaidPurchaseTransition> | "startPaid",
    invocation: Pick<PurchaseInput, "successUrl" | "cancelUrl">,
  ) => Effect.Effect<void, E>;
  readonly admitOperation: (
    tx: JazzTransaction,
    operation: PurchaseOperationFacts,
  ) => Effect.Effect<void, E>;
  readonly continuePurchase: (
    operationId: string,
    invocation: {
      readonly successUrl?: string | undefined;
      readonly cancelUrl?: string | undefined;
      readonly approvedReturnOrigins: readonly string[];
    },
    created: boolean,
  ) => Effect.Effect<{ readonly changed: boolean; readonly result: SubscribeResult }, E>;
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
    successUrl:
      input.successUrl === undefined
        ? undefined
        : resolveReturnDestination(input.successUrl, returnUrlBase, approvedReturnOrigins),
    cancelUrl:
      input.cancelUrl === undefined
        ? undefined
        : resolveReturnDestination(input.cancelUrl, returnUrlBase, approvedReturnOrigins),
  }));
}

type PurchaseTerms = {
  readonly planId: string;
  readonly amountMinor: bigint | null;
  readonly currency: string | null;
  readonly billingInterval: string | null;
};

// @lat: [[purchases#Identity and captured intent]]
// Decode admitted timing without selecting intent from current prices.
export function decodeCapturedPurchaseTransition(
  source: PurchaseTerms,
  target: PurchaseTerms,
  resume: boolean,
  replacementTiming: "immediate" | "periodEnd" | null,
): "resume" | "free" | "schedule" | "upgrade" | "crossCurrency" | undefined {
  if (source.amountMinor === null) return;
  if (resume)
    return replacementTiming === null && source.planId === target.planId ? "resume" : undefined;
  if (source.planId === target.planId) return;
  if (target.amountMinor === null) return replacementTiming === null ? "free" : undefined;
  if (source.currency === null || target.currency === null) return;
  if (source.currency !== target.currency)
    return replacementTiming === null ? "crossCurrency" : undefined;
  if (replacementTiming === "immediate")
    return target.amountMinor > source.amountMinor ? "upgrade" : undefined;
  if (replacementTiming === "periodEnd") return "schedule";
  return undefined;
}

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
  // Captured timing survives policy changes. Missing timing cannot authorize an upgrade.
  if (target.amountMinor > source.amountMinor) {
    if (capturedTiming === null) return;
    return "upgrade";
  }
  if (capturedTiming === "immediate") return;
  return "schedule";
}
