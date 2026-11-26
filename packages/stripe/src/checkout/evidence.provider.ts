import { Effect } from "effect";
import type Stripe from "stripe";
import { SynzaError } from "synza/effect";
import type { PriceTerms } from "../catalog/stripePriceTerms.provider.ts";
import type { AppliedTerms } from "../jazz/stripe.payloads.ts";
import type { InvoiceRevision } from "../invoice/projection.storage.ts";
import {
  verifySubscriptionEvidence,
  type VerifiedSubscriptionEvidence,
} from "../subscription/evidence.provider.ts";

export type VerifiedCheckoutActivation = VerifiedSubscriptionEvidence & {
  readonly appliedTerms: AppliedTerms;
  readonly status: "active";
};

// @lat: [[subscriptions#Qualifying settlement]]
// Checkout keeps its original current-term admission gate. Other consumers bind
// an exact invoice and service period through the shared provider verifier.
export const verifyCheckoutActivation = Effect.fnUntraced(function* (options: {
  readonly stripe: Stripe;
  readonly session: Stripe.Checkout.Session;
  readonly operationId: string;
  readonly planVersionId: string;
  readonly stripeCustomerId: string;
  readonly productId: string;
  readonly priceId: string;
  readonly terms: PriceTerms;
  readonly now: Date;
  readonly authorizedDiscountIds: readonly string[];
  readonly beforeInvoiceRead?:
    | ((invoiceId: string) => Effect.Effect<InvoiceRevision, SynzaError>)
    | undefined;
}): Effect.fn.Return<VerifiedCheckoutActivation | undefined, SynzaError> {
  const verified = yield* verifySubscriptionEvidence({
    ...options,
    intent: { kind: "checkout", session: options.session },
  });
  if (!verified || verified.status !== "active" || verified.appliedTerms === null) return undefined;
  return { ...verified, status: "active", appliedTerms: verified.appliedTerms };
});
