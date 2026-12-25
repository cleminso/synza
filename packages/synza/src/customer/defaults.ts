/* Assign published Free defaults in the Customer creation transaction. */
import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { resolveDefaults } from "#catalog/offers.ts";
import type { SynzaCustomer } from "#jazz/bindings/jazz.generated.ts";
import type { BillingContext } from "#setup/context.ts";
import { activateFree } from "#subscription/activation.ts";

// @lat: [[customer#Free defaults]]
export const activateDefaults = Effect.fnUntraced(function* (
  ctx: Pick<BillingContext, "tables" | "catalog">,
  tx: JazzTransaction,
  customer: Pick<SynzaCustomer, "id" | "customerId">,
  activatedAt: Date,
) {
  const offers = yield* resolveDefaults(tx, ctx);
  const activations = [];
  for (const offer of offers)
    activations.push(yield* activateFree(ctx, tx, customer, offer, activatedAt));
  return activations;
});
