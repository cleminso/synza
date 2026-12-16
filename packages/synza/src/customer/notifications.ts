/* Read current assignments by native identity after acceptance, without allowance maintenance. */
import { Effect, Option } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { billingTransaction } from "#jazz/billingTransaction.ts";
import type { app } from "#jazz/bindings/jazz.generated.ts";
import { subscriptionSummaries } from "#subscription/summary.ts";
import type { Observations, SubscriptionSummary } from "#subscription/summary.ts";

interface Payload {
  readonly customerId: string;
  readonly subscriptions: readonly SubscriptionSummary[];
}
export interface CustomerHandlers {
  readonly "customer.updated"?: (input: { payload: Payload }) => unknown;
  readonly "*"?: (input: { event: { name: "customer.updated"; payload: Payload } }) => unknown;
}

// @lat: [[webhook#Handler execution]]
export function notifications(
  db: JazzDb,
  tables: typeof app,
  on: CustomerHandlers | undefined,
  observations: Observations<unknown>,
) {
  const named = on?.["customer.updated"];
  const wildcard = on?.["*"];
  if (!named && !wildcard) return undefined;
  return Effect.fnUntraced(function* (customerId: string) {
    const payload = yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const customer = yield* tx.one(tables.synza_customer.where({ id: customerId }));
        if (Option.isNone(customer)) return;
        const rows = yield* tx.all(
          tables.synza_subscription.where({ customerId }).include({ planVersion: true }),
        );
        const subscriptions = yield* subscriptionSummaries(tx, rows, observations);
        return { customerId: customer.value.customerId, subscriptions };
      }),
    ).pipe(Effect.catchCause(() => Effect.logWarning("Could not read Customer for notification.")));
    if (!payload) return;
    if (named) yield* attempt(() => named({ payload: structuredClone(payload) }));
    if (wildcard) yield* attempt(() => wildcard({ event: { name: "customer.updated", payload } }));
  });
}

function attempt(call: () => unknown) {
  return Effect.tryPromise(async () => call()).pipe(
    Effect.catch(() => Effect.logWarning("Customer notification failed.")),
  );
}
