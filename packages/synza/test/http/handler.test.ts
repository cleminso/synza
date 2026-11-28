import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { makeBillingHandler } from "../../src/http/billing.handler.ts";
import { SynzaError } from "../../src/error/synzaError.ts";

const request = (path = "/synza/api/subscribe", options: RequestInit = {}) =>
  new Request(`https://api.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ planId: "pro", successUrl: "/success", cancelUrl: "/cancel" }),
    ...options,
  });

describe("Billing command HTTP boundary", () => {
  // @lat: [[billingApi#Customer resolution]]
  it.effect("parses once and passes trusted identity and validated input to execution", () =>
    Effect.gen(function* () {
      const seen: unknown[] = [];
      const handler = makeBillingHandler({
        identify: async ({ request, action, input }) => {
          assert.isTrue(request.bodyUsed);
          seen.push({ action, input });
          return { customerId: "customer", email: "billing@example.com" };
        },
        runtime: {
          guard: (effect) => effect,
          guardHandler: (handler) => handler,
        },
        webhook: () => Effect.die("Unexpected webhook."),
        execute: (identity, command) =>
          Effect.sync(() => {
            seen.push({ identity, command });
            return { status: "accepted" as const, paymentUrl: null };
          }),
      });
      const response = yield* handler(request());
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(yield* Effect.promise(() => response.json()), {
        status: "accepted",
        paymentUrl: null,
      });
      assert.deepStrictEqual(seen, [
        {
          action: "subscribe",
          input: { planId: "pro", successUrl: "/success", cancelUrl: "/cancel" },
        },
        {
          identity: { customerId: "customer", email: "billing@example.com" },
          command: {
            action: "subscribe",
            input: { planId: "pro", successUrl: "/success", cancelUrl: "/cancel" },
          },
        },
      ]);
    }),
  );

  // @lat: [[billingApi#Shared errors]]
  it.effect.each([
    [request("/other"), 404, "NOT_FOUND"],
    [request(undefined, { method: "GET", body: undefined }), 405, "METHOD_NOT_ALLOWED"],
    [
      request(undefined, { headers: { "content-type": "text/plain" } }),
      415,
      "UNSUPPORTED_MEDIA_TYPE",
    ],
    [request(undefined, { body: "{" }), 400, "INVALID_INPUT"],
    [request(undefined, { body: "[]" }), 400, "INVALID_INPUT"],
    [
      request(undefined, {
        body: JSON.stringify({
          planId: "pro",
          successUrl: "/",
          cancelUrl: "/",
          customerId: "bad\u0000",
        }),
      }),
      400,
      "INVALID_INPUT",
    ],
    [
      request(undefined, { body: JSON.stringify({ planId: "", successUrl: "/", cancelUrl: "/" }) }),
      400,
      "INVALID_INPUT",
    ],
  ] as const)(
    "rejects invalid HTTP input %# before identification and execution",
    ([input, status, code]) =>
      Effect.gen(function* () {
        const response = yield* makeBillingHandler({
          runtime: { guard: (effect) => effect, guardHandler: (handler) => handler },
          identify: () => {
            throw new Error("Identification must not run.");
          },
          webhook: () => Effect.die("Unexpected webhook."),
          execute: () => Effect.die("Unexpected billing execution."),
        })(input);
        assert.strictEqual(response.status, status);
        assert.strictEqual((yield* Effect.promise(() => response.json())).code, code);
        if (status === 405) assert.strictEqual(response.headers.get("allow"), "POST");
      }),
  );

  // @lat: [[authorization#Host boundary#HTTP controls]]
  it.effect.each([undefined, "null", "https://evil.example", "https://api.example/path"])(
    "rejects cookie requests with invalid Origin %s before host work",
    (origin) =>
      Effect.gen(function* () {
        const response = yield* makeBillingHandler({
          runtime: { guard: (effect) => effect, guardHandler: (handler) => handler },
          identify: () => {
            throw new Error("Origin rejection must precede host work.");
          },
          webhook: () => Effect.die("Unexpected webhook."),
          execute: () => Effect.die("Unexpected execution."),
        })(
          request(undefined, {
            headers: {
              "content-type": "application/json",
              cookie: "session=present",
              ...(origin === undefined ? {} : { origin }),
            },
          }),
        );
        assert.strictEqual(response.status, 403);
        assert.strictEqual((yield* Effect.promise(() => response.json())).code, "FORBIDDEN");
      }),
  );

  it.effect("supports approved cross-origin portal requests under a custom root", () =>
    Effect.gen(function* () {
      const response = yield* makeBillingHandler({
        basePath: "/billing",
        approvedRequestOrigins: ["https://app.example"],
        identify: () => ({ customerId: "customer" }),
        runtime: { guard: (effect) => effect, guardHandler: (handler) => handler },
        webhook: () => Effect.die("Unexpected webhook."),
        execute: (identity, command) => {
          assert.strictEqual(identity.customerId, "customer");
          assert.deepStrictEqual(command, {
            action: "customerPortal",
            input: { returnUrl: "/billing" },
          });
          return Effect.succeed({ url: "https://billing.stripe.com/session" });
        },
      })(
        request("/billing/api/customer-portal", {
          headers: {
            "content-type": "application/json; charset=utf-8",
            cookie: "session=present",
            origin: "https://app.example",
          },
          body: JSON.stringify({ returnUrl: "/billing", customerId: "customer" }),
        }),
      );
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(yield* Effect.promise(() => response.json()), {
        url: "https://billing.stripe.com/session",
      });
    }),
  );

  // @lat: [[billingApi#Customer resolution]]
  it.effect.each([
    "missing",
    "null",
    "mismatch",
    "invalidIdentity",
    "forbidden",
    "exception",
  ] as const)("rejects %s identity without billing execution", (kind) =>
    Effect.gen(function* () {
      let executions = 0;
      const identify =
        kind === "missing"
          ? undefined
          : () => {
              if (kind === "null") return null;
              if (kind === "forbidden")
                throw new SynzaError({ code: "FORBIDDEN", message: "Action denied." });
              if (kind === "exception") throw new Error("secret credential");
              return { customerId: kind === "invalidIdentity" ? "customer\u0000" : "trusted" };
            };
      const response = yield* makeBillingHandler({
        identify,
        runtime: { guard: (effect) => effect, guardHandler: (handler) => handler },
        webhook: () => Effect.die("Unexpected webhook."),
        execute: () =>
          Effect.sync(() => {
            executions++;
            return { status: "accepted" as const, paymentUrl: null };
          }),
      })(
        request(undefined, {
          body: JSON.stringify({
            planId: "pro",
            successUrl: "/",
            cancelUrl: "/",
            ...(kind === "mismatch" ? { customerId: "untrusted" } : {}),
          }),
        }),
      );
      assert.strictEqual(
        response.status,
        kind === "missing" || kind === "null"
          ? 401
          : kind === "exception" || kind === "invalidIdentity"
            ? 500
            : 403,
      );
      assert.notInclude(yield* Effect.promise(() => response.text()), "secret credential");
      assert.strictEqual(executions, 0);
    }),
  );

  it.effect("preserves the original unread webhook request and provider response", () =>
    Effect.gen(function* () {
      const original = request("/billing/webhook", {
        headers: { cookie: "present" },
        body: "raw-signed-bytes",
      });
      const providerResponse = new Response("receipt", { status: 202 });
      const response = yield* makeBillingHandler({
        basePath: "/billing",
        runtime: { guard: (effect) => effect, guardHandler: (handler) => handler },
        webhook: (received) => {
          assert.strictEqual(received, original);
          assert.isFalse(received.bodyUsed);
          return Effect.succeed(providerResponse);
        },
        execute: () => Effect.die("Unexpected command."),
      })(original);
      assert.strictEqual(response, providerResponse);
    }),
  );

  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect("encodes unavailable admission as JSON before identification", () =>
    Effect.gen(function* () {
      const response = yield* makeBillingHandler({
        runtime: {
          guard: () =>
            Effect.fail(
              new SynzaError({
                code: "SERVICE_UNAVAILABLE",
                message: "Billing processing is unavailable.",
              }),
            ),
          guardHandler: (handler) => handler,
        },
        identify: () => {
          throw new Error("Closed admission must precede host work.");
        },
        webhook: () => Effect.die("Unexpected webhook."),
        execute: () => Effect.die("Unexpected execution."),
      })(request());
      assert.strictEqual(response.status, 503);
      assert.deepStrictEqual(yield* Effect.promise(() => response.json()), {
        code: "SERVICE_UNAVAILABLE",
        message: "Billing processing is unavailable.",
      });
    }),
  );
});
