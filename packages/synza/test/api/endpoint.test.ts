import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { isStripeAuthenticationAction } from "synza/provider";

import { commands } from "#api/commands.ts";
import { toSynzaError } from "#api/failure.ts";
import { defineEndpoint, errorResponse } from "#api/http.ts";
import { acceptVersion, prepareCatalog } from "#catalog/versions.ts";
import { readRequest } from "#purchase/contracts.ts";

import { free, freeSelectionContext } from "../customer/free.ts";
import { app, database } from "../jazz/memory.ts";

const purchaseId = "ce68ecfb-5888-49a2-9482-0a9c152bb324";

// @lat: [[customer#Identify HTTP requests]]
it.effect("passes the persisted Customer to the command after accepting initial grants", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const catalog = prepareCatalog([free], "usd");
    yield* acceptVersion(db, app, catalog.entries[0], catalog.currency);
    const ctx = freeSelectionContext(db, app, catalog);
    ctx.identify = () => ({ id: "org", metadata: { team: "a" } });
    const endpoint = defineEndpoint({
      command: commands.purchase,
      input: readRequest,
      execute: Effect.fnUntraced(function* (_, input, { caller }) {
        const customers = yield* db.all(app.synza_customer);
        assert.lengthOf(customers, 1);
        assert.deepStrictEqual(caller.customer, customers[0]);
        assert.deepInclude(caller.customer, {
          customerId: input.customerId,
          metadata: { team: "a" },
        });
        const grants = yield* db.all(app.synza_entitlement);
        assert.lengthOf(grants, 1);
        assert.include(grants[0], { synzaCustomerId: customers[0].id, balance: 10n });
        return { purchaseId, status: "accepted", paymentUrl: null } as const;
      }),
    });
    yield* endpoint.execute(ctx, new Request("https://shop.test/synza/api/purchase"), {
      planId: "pack",
    });
  }),
);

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
it.effect("authorizes before execution and returns only a checked response snapshot", () =>
  Effect.gen(function* () {
    const db = yield* database;
    const request = new Request("https://shop.test/synza/api/purchase");
    for (const extra of [false, true]) {
      const ctx = freeSelectionContext(db, app, prepareCatalog([free], "usd"));
      let executions = 0;
      let read = false;
      const result = {
        purchaseId,
        status: "interaction_required" as const,
        get paymentUrl() {
          if (read) return "private";
          read = true;
          return "https://shop.test/pay";
        },
        ...(extra ? { diagnostic: "private" } : {}),
      };
      const endpoint = defineEndpoint({
        command: commands.purchase,
        input: readRequest,
        execute: () =>
          Effect.sync(() => {
            executions++;
            return result;
          }),
      });
      const input = { planId: "pack" };
      // @lat: [[billingApi#Customer resolution]]
      const denied = yield* Effect.flip(endpoint.execute(ctx, request, input));
      assert.strictEqual(toSynzaError(denied, () => undefined).code, "UNAUTHENTICATED");
      assert.strictEqual(executions, 0);
      assert.isFalse(read);
      ctx.identify = () => ({ id: "org" });
      const output = endpoint.execute(ctx, request, input);
      if (extra) {
        const response = errorResponse(toSynzaError(yield* Effect.flip(output), () => undefined));
        assert.strictEqual(response.status, 500);
        assert.deepStrictEqual(yield* Effect.promise(() => response.json()), {
          code: "INTERNAL_ERROR",
          message: "Billing could not complete the request.",
        });
      } else {
        const response = Response.json(yield* output);
        assert.deepStrictEqual(yield* Effect.promise(() => response.json()), {
          purchaseId,
          status: "interaction_required",
          paymentUrl: "https://shop.test/pay",
        });
      }
      assert.strictEqual(executions, 1);
    }
  }),
);
