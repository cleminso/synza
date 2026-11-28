import { assert, describe, it } from "@effect/vitest";
import { throws } from "node:assert/strict";
import { resolveReturnDestination } from "../../src/billing/returnDestination.model.ts";
import {
  captureDestinations,
  PurchaseError,
  resolveDestinations,
} from "../../src/subscription/purchase.model.ts";

// @lat: [[billingApi#Return destinations]]
describe("shared return destinations", () => {
  const origins = ["https://app.example", "https://other.example"];

  it("resolves only explicit frontend bases and approved origins", () => {
    assert.strictEqual(
      resolveReturnDestination("/billing", "https://app.example/base", origins),
      "https://app.example/billing",
    );
    for (const [value, base, code] of [
      ["/billing", undefined, "INVALID_INPUT"],
      ["https://unapproved.example/billing", undefined, "FORBIDDEN"],
      ["//other.example/billing", "https://app.example", "INVALID_INPUT"],
      ["/\\other.example", "https://app.example", "INVALID_INPUT"],
      ["https://user:secret@app.example", undefined, "INVALID_INPUT"],
      ["http://app.example", undefined, "INVALID_INPUT"],
      ["https://app.example/\n", undefined, "INVALID_INPUT"],
    ] as const) {
      throws(() => resolveReturnDestination(value, base, origins), { code });
    }
    assert.strictEqual(
      resolveReturnDestination("/billing", "http://localhost:3000", ["http://localhost:3000"]),
      "http://localhost:3000/billing",
    );
  });

  it("preserves purchase capture, replay destinations, and failure types", () => {
    const input = { successUrl: "/success", cancelUrl: "/cancel" };
    const captured = captureDestinations(input, "https://app.example/base", origins);
    assert.deepStrictEqual(captured, {
      returnUrlBase: "https://app.example/base",
      successUrl: "https://app.example/success",
      cancelUrl: "https://app.example/cancel",
    });
    assert.deepStrictEqual(resolveDestinations(input, captured.returnUrlBase, origins), captured);
    // Replay does not approve an unused captured base when both URLs are absolute.
    assert.deepStrictEqual(
      resolveDestinations(
        { successUrl: "https://other.example/yes", cancelUrl: "https://other.example/no" },
        "https://app.example/base",
        ["https://other.example"],
      ),
      {
        returnUrlBase: "https://app.example/base",
        successUrl: "https://other.example/yes",
        cancelUrl: "https://other.example/no",
      },
    );
    assert.throws(() => captureDestinations(input, "https://app.example", []), PurchaseError);
    throws(() => resolveDestinations(input, undefined, origins), {
      code: "INVALID_INPUT",
    });
  });
});
