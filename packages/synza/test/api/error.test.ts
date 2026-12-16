import { inspect } from "node:util";

import { assert, it } from "@effect/vitest";
import { Redacted } from "effect";

import { toSynzaError } from "#api/error.ts";
import { PurchaseContinuationFailed } from "#purchase/errors.ts";

// @lat: [[boundaries#Failures and diagnostics]]
it("retains the purchase identity and provider failure outside public diagnostics", () => {
  const provider = { _tag: "DispatchUnknown", details: "private provider response" };
  const failure = new PurchaseContinuationFailed({
    purchaseId: "private purchase ID",
    cause: Redacted.make(provider),
  });
  const error = toSynzaError(failure, (cause) =>
    cause === provider ? "OUTCOME_UNKNOWN" : undefined,
  );
  assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
  assert.notInclude(JSON.stringify(error), "private");
  assert.notInclude(inspect(error), "private");
  if (!Redacted.isRedacted(error.cause)) return assert.fail("Expected a private cause");
  assert.strictEqual(Redacted.value(error.cause), failure);
});
