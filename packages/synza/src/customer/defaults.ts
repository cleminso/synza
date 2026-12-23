/* Assign published Free defaults in the Customer creation transaction. */
import { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import { resolveDefaults } from "#catalog/offers.ts";
import type { Catalog } from "#catalog/versions.ts";
import { grantSubscription } from "#entitlement/grants.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";

// @lat: [[customer#Free defaults]]
export const activateDefaults = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: typeof app,
  catalog: Catalog,
  customerId: string,
  activatedAt: Date,
) {
  const offers = yield* resolveDefaults(tx, { tables, catalog });
  for (const { planVersion, inclusions } of offers) {
    const assignment = yield* tx.insert(tables.synza_subscription, {
      customerId,
      planVersionId: planVersion.id,
      phase: "accepted",
      activatedAt,
      eligibility: "eligible",
    });
    yield* grantSubscription(tx, tables, assignment, activatedAt, inclusions);
    // @lat: [[activity#Activity kinds]]
    yield* tx.insert(tables.synza_activity_log, {
      kind: "subscription.activated",
      customerId,
      subscriptionId: assignment.id,
      planVersionId: planVersion.id,
      recordedAt: activatedAt,
      effectiveAt: activatedAt,
      details: {},
    });
  }
  return offers.length > 0;
});
