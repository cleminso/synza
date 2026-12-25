/* Assign published Free defaults in the Customer creation transaction. */
import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { resolveDefaults } from "#catalog/offers.ts";
import type { BillingContext } from "#setup/context.ts";
import { activateFree } from "#subscription/activation.ts";

// @lat: [[customer#Free defaults]]
export const activateDefaults = Effect.fnUntraced(function* (
  ctx: Pick<BillingContext, "tables" | "catalog">,
  tx: JazzTransaction,
  synzaCustomerId: string,
  activatedAt: Date,
) {
  const offers = yield* resolveDefaults(tx, ctx);
  for (const offer of offers) yield* activateFree(ctx, tx, synzaCustomerId, offer, activatedAt);
  return offers.length > 0;
});
