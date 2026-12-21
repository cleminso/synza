/* Authorize browser Subscription commands and any additional action selected by Core. */
import { Effect } from "effect";

import { authorize, identifyCustomer } from "#api/authorization.ts";
import { cancel, resume, subscribe } from "#api/commands.ts";
import { defineEndpoint } from "#api/http.ts";
import type { BillingContext } from "#setup/context.ts";

import { readRequest, readRenewalRequest } from "./api.ts";
import type { RenewalRequest } from "./api.ts";
import { renew } from "./renewal.ts";
import { executeSubscribe } from "./subscribe.ts";

// @lat: [[billingApi#Customer resolution]]
export const subscriptionCommands = [
  defineEndpoint({
    command: subscribe,
    input: readRequest,
    execute: Effect.fnUntraced(function* (ctx, request, input) {
      const { profile, destinations } = yield* authorize(ctx, request, {
        action: subscribe.action,
        input: { ...input },
      });
      return yield* executeSubscribe(ctx, {
        input: { ...input, customerId: profile.id },
        destinations,
        caller: {
          kind: "http",
          profile,
          authorize: ({ action, planId }) =>
            identifyCustomer(ctx, request, {
              action,
              input: { planId, customerId: profile.id },
            }).pipe(Effect.asVoid),
        },
      });
    }),
  }),
  defineEndpoint({
    command: cancel,
    input: readRenewalRequest,
    execute: renewal(cancel.action),
  }),
  defineEndpoint({
    command: resume,
    input: readRenewalRequest,
    execute: renewal(resume.action),
  }),
] as const;

function renewal<A extends "cancel" | "resume">(action: A) {
  return Effect.fnUntraced(function* (
    ctx: BillingContext,
    request: Request,
    input: RenewalRequest,
  ) {
    const { profile } = yield* authorize(ctx, request, { action, input: { ...input } });
    return yield* renew(ctx, action, {
      input: { planId: input.planId, customerId: profile.id },
      kind: "http",
      profile,
    });
  });
}
