import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { approve } from "#api/destinations.ts";

// @lat: [[billingApi#Return destinations]]
it.effect("rejects unsafe input before URL parsing can normalize it", () =>
  Effect.gen(function* () {
    const policy = {
      returnUrlBase: "https://shop.test",
      approvedReturnOrigins: ["https://shop.test"],
    };
    for (const value of ["", " /ok", "/ok ", "//shop.test/ok", "/a\\b", "/a\tb", "/a\u0085b"]) {
      const error = yield* Effect.flip(approve(policy, value, "successUrl"));
      assert.deepInclude(error, { _tag: "InvalidDestination", reason: "Destination" });
    }
    assert.strictEqual(yield* approve(policy, "/ok", "successUrl"), "https://shop.test/ok");
  }),
);

// @lat: [[billingApi#Return destinations]]
it.effect("allows HTTP only for approved loopback origins", () =>
  Effect.gen(function* () {
    for (const origin of ["http://localhost", "http://127.1.2.3", "http://[::1]"]) {
      const url = `${origin}/ok`;
      assert.strictEqual(
        yield* approve({ approvedReturnOrigins: [origin] }, url, "cancelUrl"),
        url,
      );
    }
    for (const origin of ["http://127.example.com", "http://128.0.0.1", "http://[::2]"]) {
      const error = yield* Effect.flip(
        approve({ approvedReturnOrigins: [origin] }, origin, "cancelUrl"),
      );
      assert.deepInclude(error, { _tag: "InvalidDestination", reason: "Protocol" });
    }
    const denied = yield* Effect.flip(
      approve({ approvedReturnOrigins: [] }, "http://localhost", "cancelUrl"),
    );
    assert.strictEqual(denied._tag, "ReturnOriginDenied");
  }),
);
