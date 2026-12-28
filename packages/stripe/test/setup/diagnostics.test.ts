import { assert, it, vi } from "@effect/vitest";
import { Effect } from "effect";
import Stripe from "stripe";

import { apiVersion, stripe } from "@synza/stripe";

import { stripeProvider } from "#setup/provider.ts";

import { stripeClient } from "../customer/client.ts";

const config = { account: "acct_test", livemode: false, webhookSecret: "whsec_test" };
const endpoint = {
  id: "we_test",
  status: "enabled",
  livemode: false,
  api_version: apiVersion,
  url: "https://private.example/secret",
};

function inspect(provider: ReturnType<typeof stripeProvider>) {
  assert.isDefined(provider.diagnostics);
  return provider.diagnostics();
}

// @lat: [[cli#Commands]]
// @lat: [[runtime#Integration configuration and lifecycle#Application configuration]]
it.effect("reads the configured destination and reports only webhook evidence across pages", () =>
  Effect.gen(function* () {
    const requests: string[] = [];
    const secretKey = "sk_test_diagnostics";
    const client = stripeClient((method, path, query, headers) => {
      assert.isTrue(headers.get("authorization") === `Bearer ${secretKey}`);
      requests.push(`${method} ${path} ${headers.get("stripe-version")}`);
      if (path === "/v1/account") return Response.json({ id: config.account });
      if (path === "/v1/balance") return Response.json({ livemode: false });
      if (query.get("starting_after") === "we_disabled")
        return Response.json({ object: "list", data: [endpoint], has_more: false });
      return Response.json({
        object: "list",
        data: [{ ...endpoint, id: "we_disabled", status: "disabled" }],
        has_more: true,
      });
    });
    // Keep the SDK's authentication and request encoding. Replace only its Node transport.
    const transport = client.getApiField("httpClient");
    const request = vi
      .spyOn(Object.getPrototypeOf(Stripe.createNodeHttpClient()), "makeRequest")
      .mockImplementation(transport.makeRequest.bind(transport));
    yield* Effect.addFinalizer(() => Effect.sync(() => request.mockRestore()));
    const provider = stripe({ ...config, secretKey });
    assert.deepStrictEqual(requests, []);
    assert.deepStrictEqual(yield* inspect(provider), {
      "Stripe account": { status: "ok" },
      "Stripe mode": { status: "ok", detail: "test" },
      "Stripe webhooks": {
        status: "unavailable",
        detail: "enabled endpoint with pinned version; destination unverified",
      },
    });
    assert.deepStrictEqual(
      requests.sort(),
      ["account", "balance", "webhook_endpoints", "webhook_endpoints"].map(
        (path) => `GET /v1/${path} ${apiVersion}`,
      ),
    );
  }),
);

it.effect("reports account and mode mismatches without listing webhooks", () =>
  Effect.gen(function* () {
    const requests: string[] = [];
    const client = stripeClient((_, path) => {
      requests.push(path);
      if (path === "/v1/account") return Response.json({ id: "acct_other" });
      if (path === "/v1/balance") return Response.json({ livemode: true });
      return Response.json({ data: [], has_more: false });
    });
    assert.deepStrictEqual(yield* inspect(stripeProvider({ ...config, client })), {
      "Stripe account": { status: "failed", detail: "account mismatch" },
      "Stripe mode": { status: "failed", detail: "mode mismatch" },
      "Stripe webhooks": { status: "unavailable", detail: "destination unverified" },
    });
    assert.notInclude(requests, "/v1/webhook_endpoints");
  }),
);

it.effect("keeps independent results when Stripe rejects reads and omits error details", () =>
  Effect.gen(function* () {
    const client = stripeClient((_, path) => {
      if (path === "/v1/balance") return Response.json({ livemode: true });
      return Response.json({ error: { message: config.webhookSecret } }, { status: 403 });
    });
    assert.deepStrictEqual(yield* inspect(stripeProvider({ ...config, client, livemode: true })), {
      "Stripe account": { status: "unavailable", detail: "request failed" },
      "Stripe mode": { status: "ok", detail: "live" },
      "Stripe webhooks": { status: "unavailable", detail: "destination unverified" },
    });
  }),
);

it.effect("does not diagnose a mismatch from missing account or mode evidence", () =>
  Effect.gen(function* () {
    const client = stripeClient(() => Response.json({}, { status: 403 }));
    assert.deepStrictEqual(yield* inspect(stripeProvider({ ...config, client })), {
      "Stripe account": { status: "unavailable", detail: "invalid response" },
      "Stripe mode": { status: "unavailable", detail: "invalid response" },
      "Stripe webhooks": { status: "unavailable", detail: "destination unverified" },
    });
  }),
);

it.effect("distinguishes a denied list request from missing registrations", () =>
  Effect.gen(function* () {
    const client = stripeClient((_, path) => {
      if (path === "/v1/account") return Response.json({ id: config.account });
      if (path === "/v1/balance") return Response.json({ livemode: false });
      return Response.json({ error: { message: endpoint.url } }, { status: 403 });
    });
    const checks = yield* inspect(stripeProvider({ ...config, client }));
    assert.deepStrictEqual(checks["Stripe webhooks"], {
      status: "unavailable",
      detail: "request failed",
    });
  }),
);

// @lat: [[cli#Commands]]
it.effect("does not infer a mismatch or missing registration from malformed evidence", () =>
  Effect.gen(function* () {
    for (const id of [" ", config.account]) {
      const client = stripeClient((_, path) => {
        if (path === "/v1/account") return Response.json({ id });
        if (path === "/v1/balance") return Response.json({ livemode: false });
        return Response.json({ object: "list", data: [{}], has_more: false });
      });
      const checks = yield* inspect(stripeProvider({ ...config, client }));
      assert.strictEqual(
        checks["Stripe account"].status,
        id === config.account ? "ok" : "unavailable",
      );
      assert.strictEqual(checks["Stripe webhooks"].status, "unavailable");
    }
  }),
);

// @lat: [[stripe#Integration scope and API version]]
it.effect.each(
  [
    [],
    [{ ...endpoint, status: "disabled" }],
    [{ ...endpoint, api_version: "other" }],
    [{ ...endpoint, livemode: true }],
  ].map((data) => ({ data })),
)("rejects missing or incompatible registrations: $data", ({ data }) =>
  Effect.gen(function* () {
    const client = stripeClient((_, path) => {
      if (path === "/v1/account") return Response.json({ id: config.account });
      if (path === "/v1/balance") return Response.json({ livemode: false });
      return Response.json({ object: "list", data, has_more: false });
    });
    const checks = yield* inspect(stripeProvider({ ...config, client }));
    assert.deepStrictEqual(checks["Stripe webhooks"], {
      status: "failed",
      detail: "no enabled endpoint with pinned version",
    });
  }),
);
