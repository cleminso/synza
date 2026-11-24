import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { SynzaError } from "synza";
import { SynzaError as EffectSynzaError } from "synza/effect";
import { executePromise } from "../../src/error/executePromise.ts";

// @lat: [[billingApi#Shared errors]]
describe("Promise execution error contract", () => {
  it("exports the same error class from both surfaces", () => {
    assert.strictEqual(SynzaError, EffectSynzaError);
  });

  it("preserves the successful result", async () => {
    const result = { accepted: true };
    assert.strictEqual(await executePromise(Effect.succeed(result)), result);
  });

  it.each(["INVALID_INPUT", "OUTCOME_UNKNOWN", "SERVICE_UNAVAILABLE"])(
    "preserves an existing %s error",
    async (code) => {
      const expected = new SynzaError({ code, message: "Safe operation failure.", status: 503 });
      const error = await executePromise(Effect.fail(expected)).catch((error: unknown) => error);
      assert.strictEqual(error, expected);
    },
  );

  it("replaces unexpected defects with a safe internal error", async () => {
    const error = await executePromise(
      Effect.die(new Error("private provider credentials")),
    ).catch((error: unknown) => error);
    assert(error instanceof SynzaError);
    assert.strictEqual(error.code, "INTERNAL_ERROR");
    assert.strictEqual(error.message, "The billing operation failed.");
    assert.isUndefined(error.status);
  });

  it("preserves an operation-specific safe fallback message", async () => {
    const error = await executePromise(
      Effect.die("private storage details"),
      "The allowance operation failed.",
    ).catch((error: unknown) => error);
    assert(error instanceof SynzaError);
    assert.strictEqual(error.code, "INTERNAL_ERROR");
    assert.strictEqual(error.message, "The allowance operation failed.");
  });
});
