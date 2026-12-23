import { inspect } from "node:util";

import { assert, expectTypeOf, it } from "@effect/vitest";
import { Redacted } from "effect";
import type { Effect } from "effect";

import { SynzaError } from "#api/error.ts";
import { toSynzaError } from "#api/failure.ts";
import type { ClassifiedFailure } from "#api/failure.ts";
import { errorResponse } from "#api/http.ts";
import type { getCustomer } from "#customer/read.ts";
import { PurchaseContinuationFailed } from "#purchase/operations.ts";
import type { BillingContext } from "#setup/context.ts";

// @lat: [[boundaries#Failures and diagnostics]]
it("keeps Core failure tags visible beside open provider failures", () => {
  type ReadFailure = Effect.Error<ReturnType<typeof getCustomer>>;
  type External = Effect.Error<ReturnType<BillingContext["provider"]["webhook"]>>;
  type Missing = { readonly _tag: "Unmapped" };
  expectTypeOf<Extract<ReadFailure, { _tag: "InvalidSubscription" }>>().not.toBeNever();
  expectTypeOf<ReadFailure>().toExtend<ClassifiedFailure>();
  expectTypeOf<External | Missing>().not.toExtend<ClassifiedFailure>();
  expectTypeOf<PurchaseContinuationFailed<External | Missing>>().not.toExtend<ClassifiedFailure>();
});

// @lat: [[boundaries#Failures and diagnostics]]
it.each([
  ["OfferUnavailable", "NOT_FOUND"],
  ["InvalidOfferSelection", "INVALID_INPUT"],
  ["CycleConflict", "CONFLICT"],
  ["InvalidPlanPrices", "INTERNAL_ERROR"],
] as const)("maps %s to %s without provider classification", (_tag, code) => {
  const error = toSynzaError({ _tag }, () => assert.fail("Unexpected provider classification"));
  assert.strictEqual(error.code, code);
});

// @lat: [[boundaries#Failures and diagnostics]]
it("keeps rejected writes distinct from unknown acceptance and keeps SDK failures private", async () => {
  const classify = (error: unknown) => toSynzaError(error, () => undefined);
  assert.strictEqual(classify({ _tag: "AcceptanceUnknown" }).code, "OUTCOME_UNKNOWN");
  for (const cause of [
    { _tag: "JazzWriteRejected", code: "serialization_conflict" },
    { _tag: "UnknownExternalError", message: "private" },
    new SynzaError("RESPONSE_ERROR", 200),
    new SynzaError("TRANSPORT_ERROR"),
  ]) {
    const failure = classify(cause);
    assert.strictEqual(failure.code, "INTERNAL_ERROR");
    const response = errorResponse(failure);
    assert.strictEqual(response.status, 500);
    assert.deepStrictEqual(await response.json(), {
      code: "INTERNAL_ERROR",
      message: "Billing could not complete the request.",
    });
  }
});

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
