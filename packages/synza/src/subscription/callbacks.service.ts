import { Effect } from "effect";

type Payload = { readonly customerId: string };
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
  return Effect.tryPromise(async () => {
    await callback();
  }).pipe(Effect.catch(() => Effect.logWarning("Subscription callback failed.")));
}
