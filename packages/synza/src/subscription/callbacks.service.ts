import { Cause, Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type { BillingReads } from "../billing/billingRead.model.ts";
import {
  readCustomerSubscriptions,
  type CustomerSubscriptionTables,
  type SubscriptionSummary,
} from "../customer/customer.query.ts";

type Payload = {
  readonly customerId: string;
  readonly subscriptions: readonly SubscriptionSummary[];
};
export type SubscriptionCallbacks = {
  readonly "customer.updated"?:
    | ((context: { readonly payload: Payload }) => void | Promise<void>)
    | undefined;
  readonly "*"?:
    | ((context: {
        readonly event: { readonly name: "customer.updated"; readonly payload: Payload };
      }) => void | Promise<void>)
    | undefined;
};

// @lat: [[appEvents#Dispatch and failures]]
// Acceptance is already confirmed. Callback failure never reopens billing work.
export const notifySubscriptionChange = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: CustomerSubscriptionTables;
    readonly reads: Pick<BillingReads, "subscriptions">;
    readonly on?: SubscriptionCallbacks | undefined;
  },
  customerId: string,
) {
  const named = options.on?.["customer.updated"];
  const all = options.on?.["*"];
  if (!named && !all) return;
  const subscriptions = yield* readCustomerSubscriptions(
    options.db,
    options.tables,
    options.reads,
    customerId,
  ).pipe(
    // Optional enrichment must not fail accepted billing; cancellation still stops dispatch.
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.logWarning("Subscription callback data could not be loaded.").pipe(
            Effect.as(undefined),
          ),
    ),
  );
  if (subscriptions === undefined) return;
  const payload: Payload = { customerId, subscriptions };
  if (named) yield* notify(() => named({ payload }));
  if (all) yield* notify(() => all({ event: { name: "customer.updated", payload } }));
});

function notify(callback: () => void | Promise<void>) {
  return Effect.tryPromise(async () => {
    await callback();
  }).pipe(Effect.catch(() => Effect.logWarning("Subscription callback failed.")));
}
