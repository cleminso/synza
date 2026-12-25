/* Reconstruct the agreement from the purchased version, never the current catalog. */
import { Data, Effect, Option } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { readPlanVersion } from "#catalog/offers.ts";
import type { PurchaseOffer } from "#catalog/offers.ts";
import { getOneTimePrice } from "#catalog/prices.ts";
import type { app, SynzaPlanVersion, SynzaPurchase } from "#jazz/bindings/jazz.generated.ts";

// @lat: [[purchase#Accept payment]]
export const readPurchaseReservation = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: ReservationTables,
  purchaseId: string,
) {
  const row = yield* tx.one(tables.synza_purchase.where({ id: purchaseId }));
  return Option.filter(row, (purchase) => purchase.route !== "unavailable");
});

// @lat: [[purchase#Buy a Plan]]
export const purchaseTerms = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: TermsTables,
  row: SynzaPurchase,
) {
  const version = yield* readPlanVersion(tx, tables, row.planVersionId);
  return yield* agreementFromVersion(row, Option.getOrUndefined(version));
});

export const agreementFromVersion = Effect.fnUntraced(function* (
  row: SynzaPurchase,
  version: SynzaPlanVersion | undefined,
) {
  const price = getOneTimePrice(version?.prices);
  if (!version?.priceCurrency || Option.isNone(price))
    return yield* new InvalidPurchase({ purchaseId: row.id, field: "planVersionId" });
  return purchaseAgreement(row, version.planId, {
    unitAmountCents: BigInt(price.value.amountCents),
    currency: version.priceCurrency,
  });
});

export function purchaseAgreement(
  row: SynzaPurchase,
  planId: string,
  { unitAmountCents, currency }: Pick<PurchaseOffer, "unitAmountCents" | "currency">,
) {
  const { id: purchaseId, quantity, interaction, route, planVersionId } = row;
  return {
    purchaseId,
    synzaCustomerId: row.synzaCustomerId,
    quantity,
    interaction,
    route,
    planVersionId,
    planId,
    unitAmountCents,
    totalAmountCents: totalCents(unitAmountCents, quantity),
    currency,
  };
}

export function totalCents(unitAmountCents: bigint, quantity: bigint) {
  return unitAmountCents * quantity;
}

// @lat: [[purchase#Grant access or units]]
export function purchaseLimit(limit: bigint | null, quantity: bigint) {
  return limit === null ? null : limit * quantity;
}

export type PurchaseTerms = ReturnType<typeof purchaseAgreement>;
type ReservationTables = Pick<typeof app, "synza_purchase">;
type TermsTables = Pick<typeof app, "synza_plan_version">;

export class InvalidPurchase extends Data.TaggedError("InvalidPurchase")<{
  purchaseId: string;
  field: string;
}> {}
