type PurchaseTerms = {
  readonly planId: string;
  readonly amountMinor: bigint | null;
  readonly currency: string | null;
  readonly billingInterval: string | null;
};

// @lat: [[subscriptions#Plan selection]]
// Compare prices only within one currency and billing interval. The integration
// verifies payment and applied terms; this decision grants no target access.
export function selectPaidPurchaseTransition(
  source: PurchaseTerms,
  target: PurchaseTerms,
  resume: boolean,
): "resume" | "free" | "schedule" | "upgrade" | "crossCurrency" | undefined {
  if (source.amountMinor === null) return;
  if (resume) return "resume";
  if (target.amountMinor === null) return "free";
  if (source.currency !== target.currency) {
    return source.planId !== target.planId ? "crossCurrency" : undefined;
  }
  if (
    source.billingInterval === target.billingInterval &&
    target.amountMinor > source.amountMinor
  ) {
    return "upgrade";
  }
  return "schedule";
}
