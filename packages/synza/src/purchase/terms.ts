/* Determine what the Customer bought. */
import { Data, Effect } from "effect";
import type { JazzError, JazzTransaction } from "jazz-tools/effect";

import { isPriceList } from "#catalog/declarations.ts";
import type {
  app,
  SynzaPlanVersionPriceCurrency,
  SynzaPurchase,
} from "#jazz/bindings/jazz.generated.ts";

type PurchaseFailure =
  | { readonly _tag: "MissingPlanVersion" }
  | { readonly _tag: "InvalidPlanTerms"; readonly field: "prices" | "priceCurrency" }
  | { readonly _tag: "MissingOwner" | "MissingPurchase"; readonly customerId: string }
  | { readonly _tag: "MissingFeature"; readonly featureId: string };

export class InvalidPurchase extends Data.TaggedError("InvalidPurchase")<{
  purchaseId: string;
  planVersionId: string;
  reason: PurchaseFailure;
}> {}
type PurchaseTables = Pick<typeof app, "synza_plan_version">;

type PaymentAction =
  | {
      readonly _tag: "Checkout";
      readonly paymentUrl: string;
      readonly successUrl: string;
      readonly cancelUrl: string;
    }
  | {
      readonly _tag: "Authentication";
      readonly requiredAction: {
        readonly type: "use_stripe_sdk";
        readonly paymentIntentId: string;
        readonly clientSecret: string;
      };
    };

export type PaymentState =
  | { readonly status: "settled" }
  | { readonly status: "pending" }
  | { readonly status: "payment_required" }
  | { readonly status: "interaction_required"; readonly continuation: PaymentAction };

export interface PurchaseTerms {
  readonly purchaseId: string;
  readonly customerId: string;
  readonly planVersionId: string;
  readonly planId: string;
  readonly amount: bigint;
  readonly currency: SynzaPlanVersionPriceCurrency;
}

// @lat: [[purchase#Handle uncertain payment]]
export const purchaseTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: PurchaseTables,
  purchase: SynzaPurchase,
): Effect.fn.Return<PurchaseTerms, JazzError | InvalidPurchase> {
  const { id: purchaseId, customerId, planVersionId } = purchase;
  const version = yield* tx.one(tables.synza_plan_version.where({ id: planVersionId }));
  const {
    planId,
    prices,
    priceCurrency: currency,
  } = yield* Effect.fromOption(
    version,
    () =>
      new InvalidPurchase({
        purchaseId,
        planVersionId,
        reason: { _tag: "MissingPlanVersion" },
      }),
  );
  if (!currency || !isPriceList(prices) || prices.length !== 1 || prices[0].interval !== "once")
    return yield* new InvalidPurchase({
      purchaseId,
      planVersionId,
      reason: { _tag: "InvalidPlanTerms", field: currency ? "prices" : "priceCurrency" },
    });
  return {
    purchaseId,
    customerId,
    planVersionId,
    planId,
    amount: BigInt(prices[0].amountCents),
    currency,
  };
});
