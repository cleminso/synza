type PurchaseTerms = {
  readonly planId: string;
  readonly amountMinor: bigint | null;
  readonly currency: string | null;
  readonly billingInterval: string | null;
};

// @lat: [[subscriptions#Plan selection]]
// Compare prices only within one currency, regardless of billing interval. The integration
// verifies payment and applied terms; this decision grants no target access.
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
  // Keep captured boundary timing after policy changes. Legacy interval changes
  // stay scheduled; unmarked same-interval upgrades still need original evidence.
  if (target.amountMinor > source.amountMinor) {
    if (capturedTiming === null)
      return source.billingInterval === target.billingInterval ? undefined : "schedule";
    return "upgrade";
  }
  if (capturedTiming === "immediate") return;
  return "schedule";
}
