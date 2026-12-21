/* Admit browser purchases with an authorized Customer and approved return destinations. */
import { Effect } from "effect";

import { authorize } from "#api/authorization.ts";
import type { BillingContext } from "#setup/context.ts";

import { readRequest } from "./input.ts";
import { executePurchase } from "./operations.ts";

// @lat: [[billingApi#Client commands]]
export const purchaseCommand = {
  path: "/api/purchase",
  response: (ctx: BillingContext) => ctx.purchaseResponse,
  execute: Effect.fnUntraced(function* (ctx: BillingContext, request: Request, body: unknown) {
    const input = yield* readRequest(body);
    const { profile, destinations } = yield* authorize(ctx, request, {
      action: "purchase",
      input: { ...input },
    });
    return yield* executePurchase(ctx, { ...input, customerId: profile.id }, destinations, profile);
  }),
} as const;
