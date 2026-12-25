/* Accept payment attribution, benefits and activity in one transaction. */
import { Data, DateTime, Effect, Option } from "effect";
import type { Redacted } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import type { CheckoutDestinations } from "#api/destinations.ts";
import { occurrenceIdentity } from "#api/notifications.ts";
import type { BillingEvent } from "#api/notifications.ts";
import { grantPurchase } from "#entitlement/grants.ts";
import { AcceptanceUnknown, billingTransaction } from "#jazz/billingTransaction.ts";
import type { app, SynzaPlanFeature } from "#jazz/bindings/jazz.generated.ts";

import { InvalidPurchase } from "./terms.ts";
import type { PurchaseTerms } from "./terms.ts";

// @lat: [[purchase#Handle uncertain payment]]
export function acceptCommandPayment<E>(
  { db, tables }: { db: JazzDb; tables: Tables },
  customerId: string,
  {
    purchaseId,
    inclusions,
  }: { purchaseId: string; inclusions: readonly SynzaPlanFeature[] | undefined },
  payment: Payment<unknown, E>,
) {
  return billingTransaction(db, (tx) =>
    acceptPayment(tx, tables, payment, customerId, inclusions),
  ).pipe(
    Effect.mapError((error) =>
      error instanceof AcceptanceUnknown
        ? new SettlementUnknown({ customerId, purchaseId, cause: error.cause })
        : error,
    ),
  );
}

// Only Core can reuse the inclusions it selected during admission.
export function acceptProviderPayment<E>(
  tx: JazzTransaction,
  tables: Tables,
  payment: Payment<unknown, E>,
  customerId: string,
) {
  return acceptPayment(tx, tables, payment, customerId).pipe(
    Effect.map((result) => result.occurrence),
  );
}

// @lat: [[purchase#Accept payment]]
export const acceptPayment = Effect.fnUntraced(function* <E>(
  tx: JazzTransaction,
  tables: Tables,
  payment: Payment<unknown, E>,
  customerId: string,
  selected?: readonly SynzaPlanFeature[],
) {
  const { terms } = payment;
  const { purchaseId, synzaCustomerId, planVersionId, quantity, route, interaction } = terms;
  const row = yield* tx.one(
    tables.synza_purchase.where({
      id: purchaseId,
      synzaCustomerId,
      planVersionId,
      quantity,
      route,
      interaction,
    }),
  );
  if (Option.isNone(row) || route === "unavailable")
    return yield* new InvalidPurchase({ purchaseId, field: "agreement" });

  const accepted = row.value.acceptedAt !== null;
  yield* payment.record(tx, accepted);
  if (accepted || payment.state.status !== "settled") return { accepted, occurrence: undefined };

  const acceptedAt = yield* DateTime.nowAsDate;
  const inclusions =
    selected ?? (yield* tx.all(tables.synza_plan_feature.where({ planVersionId })));
  yield* tx.update(tables.synza_purchase, purchaseId, { acceptedAt });
  yield* grantPurchase(tx, tables, terms, inclusions);
  const activity = yield* tx.insert(tables.synza_activity_log, {
    kind: "purchase.accepted",
    synzaCustomerId,
    purchaseId,
    planVersionId,
    recordedAt: acceptedAt,
    effectiveAt: acceptedAt,
    // @lat: [[storage#Exact quantity representation]]
    details: { quantity: quantity.toString() },
  });
  // @lat: [[webhook#Commercial occurrences]]
  const purchase: BillingEvent = {
    name: "purchase.accepted",
    payload: {
      ...occurrenceIdentity(activity, { id: synzaCustomerId, customerId }),
      purchaseId,
      planId: terms.planId,
      planVersionId,
      quantity,
      acceptedAt,
    },
  };
  return { accepted: true, occurrence: purchase };
});

export type PaymentState<Action> =
  | { status: "settled" | "pending" | "payment_required" }
  | { status: "checkout"; url: string; destinations: CheckoutDestinations }
  | { status: "authentication"; action: Action };
export interface Payment<Action, E> {
  readonly terms: PurchaseTerms;
  readonly state: PaymentState<Action>;
  readonly record: (tx: JazzTransaction, accepted: boolean) => Effect.Effect<void, E>;
}
type Tables = Pick<
  typeof app,
  "synza_purchase" | "synza_plan_feature" | "synza_entitlement" | "synza_activity_log"
>;

class SettlementUnknown extends Data.TaggedError("PurchaseOutcomeUnknown")<{
  customerId: string;
  cause: Redacted.Redacted<unknown>;
  purchaseId: string;
}> {
  readonly stage = "acceptance";
}
