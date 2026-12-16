/* Accept a verified purchase once. */
import { DateTime, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { CheckoutDestinations } from "#api/destinations.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

import { InvalidPurchase } from "./terms.ts";
import type { PurchaseTerms } from "./terms.ts";

// @lat: [[purchase#Accept payment]]
export const acceptPayment = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: Tables,
  evidence: PaymentEvidence<unknown, E>,
) {
  const { terms, state, reconcile } = evidence;
  const settled = state.status === "settled";
  const { purchaseId, customerId, planVersionId } = terms;
  const row = yield* tx.one(
    tables.synza_purchase.where({ id: purchaseId, customerId, planVersionId }),
  );
  const owner = yield* tx.one(tables.synza_customer.where({ id: customerId }));
  if (Option.isNone(owner) || Option.isNone(row))
    return yield* new InvalidPurchase({
      purchaseId,
      planVersionId,
      reason: {
        _tag: Option.isNone(owner) ? "MissingOwner" : "MissingPurchase",
        customerId,
      },
    });
  if (row.value.acceptedAt !== null) {
    yield* reconcile(tx, settled ? "backfill" : "validate");
    return true;
  }
  yield* reconcile(tx, "record");
  if (settled) yield* grant(tx, tables, terms);
  return settled;
});

// @lat: [[purchase#Accept payment]]
const grant = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: Tables,
  terms: PurchaseTerms,
) {
  const { purchaseId, customerId, planVersionId } = terms;
  const acceptedAt = yield* DateTime.nowAsDate;
  yield* tx.update(tables.synza_purchase, purchaseId, { acceptedAt });
  const inclusions = yield* tx.all(tables.synza_plan_feature.where({ planVersionId }));
  for (const { featureId, limit } of inclusions)
    yield* tx.insert(tables.synza_entitlement, {
      customerId,
      purchaseId,
      featureId,
      limit,
      balance: limit,
    });
  // @lat: [[activity#Activity kinds]]
  yield* tx.insert(tables.synza_activity_log, {
    customerId,
    purchaseId,
    planVersionId,
    kind: "purchase.accepted",
    effectiveAt: acceptedAt,
    recordedAt: acceptedAt,
    details: {},
  });
});

export interface PaymentEvidence<Action, E> {
  readonly terms: PurchaseTerms;
  readonly state: PaymentState<Action>;
  readonly reconcile: (
    tx: JazzTransaction,
    mode: "validate" | "record" | "backfill",
  ) => Effect.Effect<void, E>;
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
  | "synza_customer"
  | "synza_purchase"
  | "synza_plan_feature"
  | "synza_entitlement"
  | "synza_activity_log"
>;
