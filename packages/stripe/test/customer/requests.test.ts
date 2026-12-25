import { assert, it } from "@effect/vitest";
import { Effect, Exit, Redacted, Result } from "effect";
import Stripe from "stripe";

import { remove, synchronize } from "#customer/requests.ts";
import { errorCode } from "#setup/error.ts";

import { stripeClient } from "./client.ts";

const profile = { id: "native", name: "Acme", email: null, metadata: { old: "", tier: "one" } };
const customer = { object: "customer", id: "cus_1", metadata: { synza_customer_id: profile.id } };
const deleted = { object: "customer", id: customer.id, deleted: true };
const rejection = () =>
  Response.json({ error: { type: "invalid_request_error", message: "Rejected" } }, { status: 400 });

function privateCause(error: Error) {
  if (!Redacted.isRedacted(error.cause)) return assert.fail("Expected a private cause");
  return Redacted.value(error.cause);
}

// @lat: [[stripe#Customer synchronization]]
it.effect("retries creation with the same native correlation, parameters and key", () =>
  Effect.gen(function* () {
    const requests: unknown[] = [];
    const keys: (string | null)[] = [];
    // Request events report the client default, not the per-request Stripe-Version header.
    const client = new Stripe("sk_test_local", {
      // @ts-expect-error Use a different client default to detect a missing request pin.
      apiVersion: "2026-09-30.endive",
      maxNetworkRetries: 0,
      httpClient: Stripe.createFetchHttpClient(async (input, init) => {
        const request = new Request(input, init);
        keys.push(request.headers.get("Idempotency-Key"));
        const body = new URLSearchParams(await request.text());
        requests.push([
          request.method,
          new URL(request.url).pathname,
          request.headers.get("Stripe-Version"),
          Object.fromEntries(body),
        ]);
        if (requests.length === 1) throw new Error("response lost");
        return Response.json(customer);
      }),
    });
    const stripeCustomerId = yield* synchronize(client, profile, null);
    assert.equal(stripeCustomerId, customer.id);
    const expected = [
      "POST",
      "/v1/customers",
      "2026-11-18.endive",
      {
        name: "Acme",
        email: "",
        "metadata[old]": "",
        "metadata[tier]": "one",
        "metadata[synza_customer_id]": "native",
      },
    ];
    assert.deepEqual(requests, [expected, expected]);
    assert.isOk(keys[0]);
    assert.equal(keys[0], keys[1]);
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect("sends every update to the recorded Customer without replacing metadata", () =>
  Effect.gen(function* () {
    const requests: unknown[] = [];
    const client = stripeClient((method, path, body) => {
      requests.push([method, path, Object.fromEntries(body)]);
      return Response.json({ ...customer, metadata: {} });
    });
    for (const metadata of [profile.metadata, {}, null]) {
      const stripeCustomerId = yield* synchronize(client, { ...profile, metadata }, customer.id);
      assert.equal(stripeCustomerId, customer.id);
    }
    const fields = { name: "Acme", email: "" };
    const target = ["POST", "/v1/customers/cus_1"];
    assert.deepEqual(requests, [
      [...target, { ...fields, "metadata[old]": "", "metadata[tier]": "one" }],
      [...target, fields],
      [...target, fields],
    ]);
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect("refuses invalid and reserved metadata before either mutation", () =>
  Effect.gen(function* () {
    let sent = false;
    const client = stripeClient(() => {
      sent = true;
      return Response.json(customer);
    });
    for (const metadata of [
      { synza_other: "private-value" },
      { "a][b": "x" },
      { "": "empty" },
      { a: { secret: "private-value" } },
      [],
    ]) {
      for (const stripeCustomerId of [null, customer.id]) {
        const error = yield* Effect.flip(
          synchronize(client, { ...profile, metadata }, stripeCustomerId),
        );
        assert.equal(error._tag, "InvalidMetadata");
        assert.equal(errorCode(error), "INVALID_INPUT");
        assert.notInclude(JSON.stringify(error), "private-value");
        if ("synza_other" in metadata) {
          assert.include(error.message, "synza_other");
          assert.include(error.message, "reserved");
        }
        if ("a" in metadata) assert.include(error.message, "string");
      }
    }
    assert.isFalse(sent);
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect("leaves metadata key length limits to Stripe", () =>
  Effect.gen(function* () {
    const key = "a".repeat(41);
    const requests: [string, string | null][] = [];
    const client = stripeClient((method, _, body) => {
      requests.push([method, body.get(`metadata[${key}]`)]);
      return rejection();
    });
    const error = yield* Effect.flip(
      synchronize(client, { ...profile, metadata: { [key]: "x" } }, null),
    );
    assert.equal(error._tag, "StripeCustomerOutcomeUnknown");
    assert.deepInclude(privateCause(error), { statusCode: 400 });
    assert.notInclude(JSON.stringify(error), "Rejected");
    assert.deepEqual(requests, [["POST", "x"]]);
  }),
);

// @lat: [[stripe#Remote execution and local acceptance]]
it.effect.each([
  {
    target: null,
    status: 409,
    error: { type: "invalid_request_error", code: "idempotency_key_in_use", message: "In use" },
  },
  { target: customer.id, status: 429, error: { type: "rate_limit_error" } },
])("keeps a lost POST uncertain after a $status retry response", ({ target, status, error }) =>
  Effect.gen(function* () {
    let attempts = 0;
    const client = stripeClient(() => {
      if (++attempts === 1) throw new Error("response lost");
      return Response.json({ error }, { status });
    });
    const failure = yield* Effect.flip(synchronize(client, profile, target));
    assert.equal(failure._tag, "StripeCustomerOutcomeUnknown");
    const cause = privateCause(failure);
    assert.deepInclude(cause, { statusCode: status });
    if (status === 409) assert.deepInclude(cause, { code: "idempotency_key_in_use" });
    assert.equal(attempts, 2);
  }),
);

// @lat: [[stripe#Customer synchronization]]
it.effect("requires creation evidence and rejects a different update target", () =>
  Effect.gen(function* () {
    for (const result of [
      { ...customer, id: "" },
      { ...customer, metadata: { synza_customer_id: "other" } },
      deleted,
    ]) {
      const client = stripeClient(() => Response.json(result));
      const creationError = yield* Effect.flip(synchronize(client, profile, null));
      assert.equal(creationError._tag, "StripeCustomerOutcomeUnknown");
    }
    const client = stripeClient(() => Response.json(customer));
    const updateError = yield* Effect.flip(synchronize(client, profile, "cus_other"));
    assert.equal(updateError._tag, "StripeCustomerOutcomeUnknown");
  }),
);

// @lat: [[boundaries#Failures and diagnostics]]
it.effect.each(["del", "retrieve"] as const)("preserves a Customer %s defect", (operation) =>
  Effect.gen(function* () {
    const defect = new TypeError("unexpected SDK failure");
    const requests: string[] = [];
    const client = stripeClient((method) => {
      requests.push(method);
      return method === "DELETE" ? rejection() : Response.json(deleted);
    });
    client.customers[operation] = () => {
      throw defect;
    };
    const exit = yield* Effect.exit(remove(client, customer.id));
    assert.strictEqual(Result.getOrThrow(Exit.findDefect(exit)), defect);
    assert.deepEqual(requests, operation === "del" ? [] : ["DELETE"]);
  }),
);

// @lat: [[stripe#Customer deletion]]
it.effect.each(["rejected", "lost"])(
  "verifies deletion after a %s DELETE retry response",
  (retry) =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const client = stripeClient((method, path) => {
        requests.push(`${method} ${path}`);
        if (method === "GET") return Response.json(deleted);
        if (requests.length === 1 || retry === "lost") throw new Error("response lost");
        return rejection();
      });
      yield* remove(client, customer.id);
      assert.deepEqual(requests, [
        "DELETE /v1/customers/cus_1",
        "DELETE /v1/customers/cus_1",
        "GET /v1/customers/cus_1",
      ]);
    }),
);

// @lat: [[stripe#Customer deletion]]
it.effect("confirms deletion only for the recorded identity", () =>
  Effect.gen(function* () {
    const requests: string[] = [];
    const client = stripeClient((method, path) => {
      requests.push(`${method} ${path}`);
      return Response.json(deleted);
    });
    yield* remove(client, customer.id);
    assert.deepEqual(requests, ["DELETE /v1/customers/cus_1"]);
    for (const result of [customer, { ...deleted, id: "cus_other" }]) {
      const wrong = stripeClient(() => Response.json(result));
      const error = yield* Effect.flip(remove(wrong, customer.id));
      assert.equal(error._tag, "StripeCustomerOutcomeUnknown");
    }
  }),
);

// @lat: [[customerLifecycle#Delete acceptance]]
it.effect("preserves both errors when verification fails after DELETE response loss", () =>
  Effect.gen(function* () {
    const client = stripeClient((method) => {
      if (method === "DELETE") throw new Error("response lost");
      return rejection();
    });
    const failure = yield* Effect.flip(remove(client, customer.id));
    assert.equal(failure._tag, "StripeCustomerOutcomeUnknown");
    const cause = privateCause(failure);
    assert.instanceOf(cause, AggregateError);
    assert.lengthOf(cause.errors, 2);
    assert.instanceOf(cause.errors[0], Stripe.errors.StripeConnectionError);
    assert.deepInclude(cause.errors[1], { statusCode: 400 });
  }),
);

// @lat: [[customerLifecycle#Delete acceptance]]
it.effect.each(["deleted", "id", "account"])(
  "checks a missing Customer against GET: %s",
  (result) =>
    Effect.gen(function* () {
      const methods: string[] = [];
      const client = stripeClient((method) => {
        methods.push(method);
        if (method === "GET" && result === "deleted") return Response.json(deleted);
        const param = method === "DELETE" ? "id" : result;
        return Response.json(
          { error: { type: "invalid_request_error", code: "resource_missing", param } },
          { status: 404 },
        );
      });
      if (result === "account") {
        const error = yield* Effect.flip(remove(client, customer.id));
        assert.equal(error._tag, "StripeCustomerOutcomeUnknown");
      } else {
        yield* remove(client, customer.id);
      }
      assert.deepEqual(methods, ["DELETE", "GET"]);
    }),
);

// @lat: [[stripe#Remote execution and local acceptance]]
it.effect("keeps a Stripe server error uncertain after bounded creation retries", () =>
  Effect.gen(function* () {
    let calls = 0;
    const client = stripeClient(() => {
      calls++;
      return Response.json({ error: { type: "api_error" } }, { status: 500 });
    });
    const error = yield* Effect.flip(synchronize(client, profile, null));
    assert.equal(error._tag, "StripeCustomerOutcomeUnknown");
    assert.equal(calls, 2);
  }),
);

// @lat: [[stripe#Customer deletion]]
it.effect("verifies a rejected DELETE even without a lost response", () =>
  Effect.gen(function* () {
    const methods: string[] = [];
    const client = stripeClient((method) => {
      methods.push(method);
      return rejection();
    });
    const deletionError = yield* Effect.flip(remove(client, customer.id));
    assert.equal(deletionError._tag, "StripeCustomerOutcomeUnknown");
    assert.deepEqual(methods, ["DELETE", "GET"]);
  }),
);
