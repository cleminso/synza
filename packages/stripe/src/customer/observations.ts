/* Read billing observations for Customer summaries without contacting Stripe. */
import { Data, Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";

import type { SubscriptionSummary } from "synza";

import type { app } from "#jazz/bindings/jazz.generated.ts";

class AmbiguousAssignment extends Data.TaggedError("AmbiguousAssignment")<{ reference: string }> {}

// @lat: [[customer#Customer summaries]]
export const observations = Effect.fnUntraced(function* (
  tables: typeof app,
  tx: JazzTransaction,
  ids: string[],
) {
  const rows = yield* tx.all(
    tables.synza_stripe_subscription
      .where({ currentAssignmentId: { in: ids } })
      .select("currentAssignmentId", "status", "currentPeriodStartAt", "currentPeriodEndAt"),
  );
  const result = new Map<
    string,
    Pick<SubscriptionSummary, "billingStatus" | "currentPeriodStart" | "currentPeriodEnd">
  >();
  for (const row of rows) {
    const key = row.currentAssignmentId;
    if (!key || result.has(key)) return yield* new AmbiguousAssignment({ reference: row.id });
    result.set(key, {
      billingStatus: row.status,
      currentPeriodStart: row.currentPeriodStartAt,
      currentPeriodEnd: row.currentPeriodEndAt,
    });
  }
  return result;
});
