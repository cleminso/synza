/* Assign published Free defaults in the Customer creation transaction. */
import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { resolveDefaults } from "#catalog/offers.ts";
import type { Catalog } from "#catalog/versions.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import { activateFree } from "#subscription/activation.ts";

// @lat: [[customer#Free defaults]]
export const activateDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  catalog: Catalog,
  customerId: string,
  activatedAt: Date,
) {
  const ctx = { tables, catalog };
  const offers = yield* resolveDefaults(tx, ctx);
  for (const offer of offers) yield* activateFree(ctx, tx, customerId, offer, activatedAt);
  return offers.length > 0;
});
