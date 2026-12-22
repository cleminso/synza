import { assert, it } from "@effect/vitest";
import { Effect, Exit, Result } from "effect";

import { createPrice, createProduct, updateProductName } from "#catalog/requests.ts";

import { stripeClient } from "../customer/client.ts";

const rejected = (_method: string, path: string) =>
  Response.json(
    {
      error: {
        type: "invalid_request_error",
        message: "Private details",
        param: path === "/v1/prices" ? "currency" : "private_parameter",
      },
    },
    { status: 400 },
  );

// @lat: [[boundaries#Failures and diagnostics]]
it.effect.each(["create", "update"] as const)("preserves a Product %s defect", (operation) =>
  Effect.gen(function* () {
    const client = stripeClient(rejected);
    const defect = new TypeError("unexpected SDK failure");
    client.products[operation] = async () => {
      throw defect;
    };
    let exit: Exit.Exit<unknown, unknown>;
    if (operation === "create") exit = yield* Effect.exit(createProduct(client, "Team"));
    else exit = yield* Effect.exit(updateProductName(client, "prod_team", "Team"));
    assert.strictEqual(Result.getOrThrow(Exit.findDefect(exit)), defect);
  }),
);

// @lat: [[stripe#Catalog publication]]
it.effect("distinguishes Product refusal from a lost response", () =>
  Effect.gen(function* () {
    const refused = yield* Effect.flip(createProduct(stripeClient(rejected), "Team"));
    assert.strictEqual(refused._tag, "ResourceInvalid");
    assert.notInclude(refused.reason, "private_parameter");
    const lost = stripeClient(() => {
      throw new Error("response lost");
    });
    const error = yield* Effect.flip(createProduct(lost, "Team"));
    assert.strictEqual(error._tag, "PublicationUnknown");
  }),
);

// @lat: [[stripe#Provider boundary]]
it.effect.each([401, 403, 404])("reports a refused Product request (%i) as failed", (status) =>
  Effect.gen(function* () {
    const client = stripeClient(() =>
      Response.json({ error: { type: "invalid_request_error", message: "private" } }, { status }),
    );
    const error = yield* Effect.flip(createProduct(client, "Team"));
    assert.strictEqual(error._tag, "ResourceInvalid");
    assert.notInclude(error.reason, "private");
    const rename = yield* updateProductName(client, "prod_team", "Team");
    assert.strictEqual(rename.display, "failed");
  }),
);

const quarterly = { interval: "month", intervalCount: 3, amountCents: "125" } as const;

// @lat: [[stripe#Catalog publication#Interrupted push]]
it.effect("reports the rejected Price field without Stripe's private message", () =>
  Effect.gen(function* () {
    const refused = yield* Effect.flip(
      createPrice(stripeClient(rejected), "plan", "usd", quarterly),
    );
    assert.equal(refused._tag, "ResourceInvalid");
    assert.include(refused.reason, "currency");
    assert.notInclude(refused.reason, "Private details");
  }),
);
