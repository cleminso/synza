/* Create each source's allocations inside its acceptance transaction. */
import { Data, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { app, SynzaPlanFeature, SynzaSubscription } from "#jazz/bindings/jazz.generated.ts";
import { purchaseLimit } from "#purchase/terms.ts";
import type { PurchaseTerms } from "#purchase/terms.ts";

import { isValidMeteredLimit } from "./allocations.ts";
import { firstResetAt } from "./period.ts";

type Tables = Pick<typeof app, "synza_entitlement">;

// @lat: [[entitlement#Grant allocations]]
export const grantSubscription = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  assignment: SynzaSubscription,
  activatedAt: Date,
  inclusions: readonly SynzaPlanFeature[],
) {
  const { customerId, id: subscriptionId, planVersionId } = assignment;
  const seen = new Set<string>();
  for (const { featureId, limit, resetInterval, planVersionId: version } of inclusions) {
    if (
      version !== planVersionId ||
      seen.has(featureId) ||
      (limit === null) !== (resetInterval === null) ||
      (limit !== null && !isValidMeteredLimit(limit))
    )
      return yield* new InvalidGrant({ planVersionId, featureId });
    seen.add(featureId);
    const nextResetAt = resetInterval
      ? yield* Effect.fromResult(firstResetAt(activatedAt, resetInterval))
      : null;
    yield* tx.insert(tables.synza_entitlement, {
      customerId,
      subscriptionId,
      featureId,
      limit,
      balance: limit,
      resetInterval,
      nextResetAt,
    });
  }
});

// @lat: [[purchase#Grant access or units]]
export const grantPurchase = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  terms: PurchaseTerms,
  inclusions: readonly SynzaPlanFeature[],
) {
  const { customerId, purchaseId, planVersionId, quantity } = terms;
  const seen = new Set<string>();
  for (const inclusion of inclusions) {
    const { featureId } = inclusion;
    const limit = purchaseLimit(inclusion.limit, quantity);
    if (
      inclusion.planVersionId !== planVersionId ||
      seen.has(featureId) ||
      inclusion.resetInterval !== null ||
      (limit !== null && !isValidMeteredLimit(limit))
    )
      return yield* new InvalidGrant({ planVersionId, featureId });
    seen.add(featureId);
    yield* tx.insert(tables.synza_entitlement, {
      customerId,
      purchaseId,
      featureId,
      limit,
      balance: limit,
    });
  }
});

export class InvalidGrant extends Data.TaggedError("InvalidGrant")<{
  planVersionId: string;
  featureId: string;
}> {
  override readonly message =
    "Check the accepted Plan version for duplicate or invalid Feature terms.";
}
