import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import { SynzaError, type PurchaseInput, type SubscribeResult } from "synza/effect";
import { selectSubscription } from "../../../synza/src/subscription/subscribe.service.ts";
import { makePurchaseIntegration } from "./purchase.binding.ts";
import { stripeOperationError } from "../internal/stripeError.ts";
import type { CheckoutOptions } from "../checkout/purchase.storage.ts";
import { notifySubscriptionChange } from "./callbacks.service.ts";
import type { PaidPurchaseTables } from "./paidPurchase.storage.ts";

export type SubscribeTables = PaidPurchaseTables;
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

export type SubscribeOptions = {
  readonly db: JazzDb;
  readonly tables: SubscribeTables;
  readonly returnUrlBase?: string | undefined;
  readonly approvedReturnOrigins: readonly string[];
  readonly on?: SubscriptionCallbacks | undefined;
  readonly apiKey?: string | undefined;
  readonly stripeConfig?: CheckoutOptions["stripeConfig"] | undefined;
};

/** Trusted direct entry point. The host authorizes each call for this Customer. */
export const subscribe = Effect.fnUntraced(function* (
  options: SubscribeOptions,
  input: PurchaseInput,
): Effect.fn.Return<SubscribeResult, SynzaError> {
  const on = { ...options.on };
  const outcome = yield* selectSubscription(
    { ...options, integration: makePurchaseIntegration(options) },
    input,
  ).pipe(Effect.mapError(stripeOperationError));
  // @lat: [[appEvents#Dispatch and failures]]
  // Notification is outside retry and acceptance. Failure never reopens work.
  if (outcome.changed) yield* notifySubscriptionChange(on, outcome.customerId);
  return outcome.result;
});
