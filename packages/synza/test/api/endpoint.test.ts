import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { isStripeAuthenticationAction } from "synza/provider";

import { subscribe } from "#api/commands.ts";
import { defineEndpoint } from "#api/http.ts";
import { errorResponse } from "#api/http.ts";
import { prepareCatalog } from "#catalog/versions.ts";
import { readRequest } from "#subscription/api.ts";

import { free, freeSelectionContext } from "../customer/free.ts";
import { app, database } from "../jazz/memory.ts";

// @lat: [[billingApi#Shared representations]]
it("rejects an inherited Stripe secret even when the action has three own fields", () => {
  const action = {
    __proto__: { clientSecret: "secret" },
    type: "use_stripe_sdk",
    paymentIntentId: "pi_test",
    extra: true,
  };
  assert.isFalse(isStripeAuthenticationAction(action));
});

// @lat: [[billingApi#Shared representations]]
it.effect("returns only the checked snapshot and rejects undeclared response fields", () =>
  Effect.gen(function* () {
    const ctx = freeSelectionContext(yield* database, app, prepareCatalog([free], "usd"));
    const request = new Request("https://shop.test/synza/api/subscribe");
    for (const extra of [false, true]) {
      let read = false;
      const result = {
        status: "interaction_required" as const,
        get paymentUrl() {
          if (read) return "private";
          read = true;
          return "https://shop.test/pay";
        },
        ...(extra ? { diagnostic: "private" } : {}),
      };
      const endpoint = defineEndpoint({
        command: subscribe,
        input: readRequest,
        execute: () => Effect.succeed(result),
      });
      const output = endpoint.execute(ctx, request, { planId: free.id });
      if (extra) {
        const response = errorResponse(yield* Effect.flip(output));
        assert.strictEqual(response.status, 500);
        assert.deepStrictEqual(yield* Effect.promise(() => response.json()), {
          code: "INTERNAL_ERROR",
          message: "Billing could not complete the request.",
        });
      } else {
        const response = Response.json(yield* output);
        assert.deepStrictEqual(yield* Effect.promise(() => response.json()), {
          status: "interaction_required",
          paymentUrl: "https://shop.test/pay",
        });
      }
    }
  }),
);
