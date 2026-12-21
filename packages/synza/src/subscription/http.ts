/* Authorize browser Subscription commands and any additional action selected by Core. */
import { Effect } from "effect";

import { authorize, identifyCustomer } from "#api/authorization.ts";
import type { BillingContext } from "#setup/context.ts";

import { cancelResponse, resumeResponse, readRequest, readRenewalRequest } from "./api.ts";
import { cancel, executeSubscribe, resume } from "./operations.ts";

// @lat: [[billingApi#Customer resolution]]
export const subscriptionCommands = [
  {
    path: "/api/subscribe",
    response: (ctx: BillingContext) => ctx.subscribeResponse,
    execute: Effect.fnUntraced(function* (ctx: BillingContext, request: Request, body: unknown) {
      const input = yield* readRequest(body);
      const { profile, destinations } = yield* authorize(ctx, request, {
        action: "subscribe",
        input: { ...input },
      });
      return yield* executeSubscribe(
        ctx,
        { ...input, customerId: profile.id },
        profile,
        destinations,
        ({ action, planId }) =>
          identifyCustomer(ctx, request, {
            action,
            input: { planId, customerId: profile.id },
          }).pipe(Effect.asVoid),
      );
    }),
  },
  { path: "/api/cancel", execute: renewal("cancel"), response: () => cancelResponse },
  { path: "/api/resume", execute: renewal("resume"), response: () => resumeResponse },
] as const;

function renewal(action: "cancel" | "resume") {
  const execute = action === "cancel" ? cancel : resume;
  return Effect.fnUntraced(function* (ctx: BillingContext, request: Request, body: unknown) {
    const input = yield* readRenewalRequest(body);
    const { profile } = yield* authorize(ctx, request, { action, input: { ...input } });
    return yield* execute(ctx, { planId: input.planId, customerId: profile.id }, profile);
  });
}
