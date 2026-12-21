/* Admit browser purchases with an authorized Customer and approved return destinations. */
import { Effect } from "effect";

import { authorize } from "#api/authorization.ts";
import { purchase } from "#api/commands.ts";
import { defineEndpoint } from "#api/http.ts";

import { readRequest } from "./input.ts";
import { executePurchase } from "./operations.ts";

// @lat: [[billingApi#Client commands]]
export const purchaseCommand = defineEndpoint({
  command: purchase,
  input: readRequest,
  execute: Effect.fnUntraced(function* (ctx, request, input) {
    const { profile, destinations } = yield* authorize(ctx, request, {
      action: purchase.action,
      input: { ...input },
    });
    return yield* executePurchase(ctx, { ...input, customerId: profile.id }, destinations, profile);
  }),
});
