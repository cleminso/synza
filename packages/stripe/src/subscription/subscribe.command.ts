import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { SynzaError } from "synza/error";
import {
  subscribe as subscribeWithIntegration,
  type PurchaseInput,
  type SubscribeResult,
} from "synza/subscription";
import type { SubscriptionCallbacks } from "synza/subscription";

import type { PaidPurchaseTables } from "./paidPurchase.storage.ts";
import { makePurchaseIntegration } from "./purchase.binding.ts";
import type { PurchaseExecutionConfig } from "./purchaseExecution.model.ts";
import { makeSubscriptionRead, type SubscriptionReadTables } from "./subscription.query.ts";

export type SubscribeTables = PaidPurchaseTables & SubscriptionReadTables;

export type SubscribeOptions = {
  readonly db: JazzDb;
  readonly tables: SubscribeTables;
  readonly returnUrlBase?: string | undefined;
  readonly approvedReturnOrigins: readonly string[];
  readonly on?: SubscriptionCallbacks | undefined;
  readonly apiKey?: string | undefined;
  readonly stripeConfig?: PurchaseExecutionConfig["stripeConfig"] | undefined;
};

/** Trusted direct entry point. The host authorizes each call for this Customer. */
export const subscribe = Effect.fnUntraced(function* (
  options: SubscribeOptions,
  input: PurchaseInput,
): Effect.fn.Return<SubscribeResult, SynzaError> {
  return yield* subscribeWithIntegration(
    {
      ...options,
      integration: makePurchaseIntegration(options),
      reads: { subscriptions: makeSubscriptionRead(options.tables) },
    },
    input,
  );
});
