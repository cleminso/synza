import { Effect } from "effect";
import type { SubscriptionCallbacks } from "./subscribe.command.ts";

// @lat: [[appEvents#Dispatch and failures]]
// Acceptance is already confirmed. Callback failure never reopens billing work.
export const notifySubscriptionChange = Effect.fnUntraced(function* (
  on: SubscriptionCallbacks | undefined,
  customerId: string,
) {
  const named = on?.["customer.updated"];
  const all = on?.["*"];
  const payload = { customerId };
  if (named) yield* notify(() => named({ payload }));
  if (all) yield* notify(() => all({ event: { name: "customer.updated", payload } }));
});

function notify(callback: () => void | Promise<void>) {
  return Effect.tryPromise({
    try: async () => {
      await callback();
    },
    catch: () => undefined,
  }).pipe(Effect.catch(() => Effect.logWarning("Subscription callback failed.")));
}
