/* Accept a verified purchase once. */
import { DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { CheckoutDestinations } from "#api/destinations.ts";
import { grantPurchase } from "#entitlement/grants.ts";
import type { app, SynzaPlanFeature } from "#jazz/bindings/jazz.generated.ts";

import { InvalidPurchase } from "./terms.ts";
import type { PurchaseTerms } from "./terms.ts";

// @lat: [[purchase#Accept payment]]
export const acceptPayment = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: Tables,
  evidence: PaymentEvidence<unknown, E>,
  selected?: readonly SynzaPlanFeature[],
) {
  const { terms, state } = evidence;
  const settled = state.status === "settled";
  const { purchaseId, customerId, planVersionId } = terms;
  const row = yield* tx.one(
    tables.synza_purchase.where({ id: purchaseId, customerId, planVersionId }),
  );
  // Deletion removes the Purchase, its binding and the non-replaceable Customer link together.
  if (Option.isNone(row))
    return yield* new InvalidPurchase({
      purchaseId,
      planVersionId,
      reason: { _tag: "MissingPurchase", customerId },
    });
  // @lat: [[purchase#Grant access or units]]
  if (row.value.quantity !== terms.quantity)
    return yield* new InvalidPurchase({
      purchaseId,
      planVersionId,
      reason: { _tag: "QuantityMismatch", expected: row.value.quantity, received: terms.quantity },
    });
  const accepted = row.value.acceptedAt !== null;
  yield* evidence.record(tx, accepted);
  if (accepted) return true;
  if (settled) yield* settle(tx, tables, terms, selected);
  return settled;
});

// @lat: [[purchase#Accept payment]]
const settle = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  terms: PurchaseTerms,
  selected: readonly SynzaPlanFeature[] | undefined,
) {
  const { purchaseId, customerId, planVersionId } = terms;
  const acceptedAt = yield* DateTime.nowAsDate;
  yield* tx.update(tables.synza_purchase, purchaseId, { acceptedAt });
  const inclusions =
    selected ?? (yield* tx.all(tables.synza_plan_feature.where({ planVersionId })));
  yield* grantPurchase(tx, tables, terms, inclusions);
  // @lat: [[activity#Activity kinds]]
  yield* tx.insert(tables.synza_activity_log, {
    customerId,
    purchaseId,
    planVersionId,
    kind: "purchase.accepted",
    effectiveAt: acceptedAt,
    recordedAt: acceptedAt,
    details: { quantity: Number(terms.quantity) },
  });
});

export interface PaymentEvidence<Action, E> {
  readonly terms: PurchaseTerms;
  readonly state: PaymentState<Action>;
  readonly record: (tx: JazzTransaction, accepted: boolean) => Effect.Effect<void, E>;
}

export type PaymentState<Action> =
  | { readonly status: "settled" | "pending" | "payment_required" }
  | {
      readonly status: "interaction_required";
      readonly continuation:
        | (CheckoutDestinations & { readonly _tag: "Checkout"; readonly paymentUrl: string })
        | { readonly _tag: "Authentication"; readonly requiredAction: Action };
    };

type Tables = Pick<
  typeof app,
  "synza_purchase" | "synza_plan_feature" | "synza_entitlement" | "synza_activity_log"
>;
