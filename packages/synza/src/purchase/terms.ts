/* Determine what the Customer bought. */
import { Data, Effect, Option, Result } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { getOneTimePrice } from "#catalog/prices.ts";
import type {
  app,
  SynzaPlanVersion,
  SynzaPlanVersionPriceCurrency,
  SynzaPurchase,
  SynzaPurchaseInteraction,
} from "#jazz/bindings/jazz.generated.ts";

// @lat: [[purchase#Handle uncertain payment]]
export const purchaseTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  purchase: SynzaPurchase,
): Effect.fn.Return<PurchaseTerms, JazzError | InvalidPurchase> {
  const version = yield* tx.one(tables.synza_plan_version.where({ id: purchase.planVersionId }));
  return yield* Effect.fromResult(retainedTerms(purchase, version));
});

export function retainedTerms(purchase: SynzaPurchase, version: Option.Option<SynzaPlanVersion>) {
  const { id: purchaseId, customerId, planVersionId } = purchase;
  if (Option.isNone(version))
    return Result.fail(
      new InvalidPurchase({ purchaseId, planVersionId, reason: { _tag: "MissingPlanVersion" } }),
    );
  const { planId, prices, priceCurrency: currency } = version.value;
  const price = getOneTimePrice(prices);
  if (!currency || Option.isNone(price))
    return Result.fail(
      new InvalidPurchase({
        purchaseId,
        planVersionId,
        reason: { _tag: "InvalidPlanTerms", field: currency ? "prices" : "priceCurrency" },
      }),
    );
  const unitAmount = BigInt(price.value.amountCents);
  return Result.succeed({
    unitAmount,
    purchaseId,
    customerId,
    planVersionId,
    planId,
    quantity: purchase.quantity,
    interaction: purchase.interaction,
    amount: unitAmount * purchase.quantity,
    currency,
  });
}

export interface PurchaseTerms {
  readonly purchaseId: string;
  readonly customerId: string;
  readonly planVersionId: string;
  readonly planId: string;
  readonly amount: bigint;
  readonly quantity: bigint;
  readonly interaction: SynzaPurchaseInteraction;
  readonly currency: SynzaPlanVersionPriceCurrency;
}

type PurchaseFailure =
  | { readonly _tag: "QuantityMismatch"; readonly expected: bigint; readonly received: bigint }
  | { readonly _tag: "MissingPlanVersion" }
  | { readonly _tag: "InvalidPlanTerms"; readonly field: "prices" | "priceCurrency" }
  | { readonly _tag: "MissingPurchase"; readonly customerId: string }
  | { readonly _tag: "MissingFeature"; readonly featureId: string };

export class InvalidPurchase extends Data.TaggedError("InvalidPurchase")<{
  purchaseId: string;
  planVersionId: string;
  reason: PurchaseFailure;
}> {}
type PurchaseTables = Pick<typeof app, "synza_plan_version">;
