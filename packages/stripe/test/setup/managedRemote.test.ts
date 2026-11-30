import { assert, describe, it } from "@effect/vitest";
import { rejects } from "node:assert/strict";
import { startLocalJazzServer } from "jazz-tools/testing";
import Stripe from "stripe";
import { createSynza } from "synza";
import { stripe } from "../../src/index.ts";
import { app } from "../../src/jazz/managed-app/jazz.generated.ts";
import permissions from "../../src/jazz/managed-app/jazz.permissions.json" with { type: "json" };

// @lat: [[storage#Store options]]
// @lat: [[storage#Database sharing and connections]]
// The real core is local. Only Stripe's destination checks use a transport double.
describe("Synza-managed remote storage", () => {
  it.each(["secret", "async credential"] as const)(
    "retains remote data after closing and reopening with %s authentication",
    async (authentication) => {
      const core = await startLocalJazzServer({ schema: app, permissions });
      let billing: Awaited<ReturnType<typeof createSynza>> | undefined;
      let credentialRequests = 0;
      const storage = {
        type: "remote" as const,
        url: core.url,
        appId: core.appId,
        ...(authentication === "secret"
          ? // Normal createJazz publishes the app and requires the core's admin credential.
            { secret: core.adminSecret }
          : {
              backendCredential: () => {
                credentialRequests++;
                return Promise.resolve(core.adminSecret);
              },
            }),
      };
      try {
        const first = destinationTransport();
        billing = await createSynza({ storage, plans: [], plugins: [first.plugin] });
        await billing.upsertCustomer({ id: "remote-customer" });
        assert.deepStrictEqual([...first.requests].sort(), ["/v1/account", "/v1/balance"]);
        if (authentication === "async credential") assert.isAbove(credentialRequests, 0);

        const duplicate = destinationTransport();
        await rejects(() => createSynza({ storage, plans: [], plugins: [duplicate.plugin] }), {
          code: "CONFLICT",
        });
        assert.deepStrictEqual(duplicate.requests, []);
        assert.strictEqual(
          (await billing.getCustomer({ id: "remote-customer" }))?.id,
          "remote-customer",
        );
        await billing.upsertCustomer({ id: "after-duplicate" });

        // Closing the managed connection must leave the same authority usable.
        await billing.close();
        billing = undefined;
        const requestsBeforeReopen = credentialRequests;
        const reopened = destinationTransport();
        billing = await createSynza({ storage, plans: [], plugins: [reopened.plugin] });
        assert.strictEqual(
          (await billing.getCustomer({ id: "remote-customer" }))?.id,
          "remote-customer",
        );
        assert.strictEqual(
          (await billing.getCustomer({ id: "after-duplicate" }))?.id,
          "after-duplicate",
        );
        await billing.upsertCustomer({ id: "after-reopen" });
        assert.strictEqual((await billing.getCustomer({ id: "after-reopen" }))?.id, "after-reopen");
        assert.deepStrictEqual([...reopened.requests].sort(), ["/v1/account", "/v1/balance"]);
        if (authentication === "async credential") {
          // A new connection obtains credentials again; this does not prove token rotation.
          assert.isAbove(credentialRequests, requestsBeforeReopen);
        }
      } finally {
        try {
          await billing?.close();
        } finally {
          await core.stop();
        }
      }
    },
    30_000,
  );

  it("rejects an incorrect remote admin secret before Stripe preparation", async () => {
    const core = await startLocalJazzServer({ schema: app, permissions });
    const transport = destinationTransport();
    let billing: Awaited<ReturnType<typeof createSynza>> | undefined;
    try {
      await rejects(
        async () => {
          billing = await createSynza({
            storage: {
              type: "remote",
              url: core.url,
              appId: core.appId,
              secret: `${core.adminSecret}-incorrect`,
            },
            plans: [],
            plugins: [transport.plugin],
          });
        },
        { code: "SERVICE_UNAVAILABLE" },
      );
      assert.deepStrictEqual(transport.requests, []);
    } finally {
      try {
        await billing?.close();
      } finally {
        await core.stop();
      }
    }
  }, 15_000);
});

function destinationTransport() {
  const requests: string[] = [];
  const httpClient = Stripe.createFetchHttpClient(async (input) => {
    const address =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(address).pathname;
    requests.push(path);
    const body =
      path === "/v1/account"
        ? { id: "acct_managed_remote" }
        : path === "/v1/balance"
          ? { livemode: false, available: [], pending: [] }
          : { error: { message: "Unexpected provider request." } };
    return new Response(JSON.stringify(body), {
      status: path === "/v1/account" || path === "/v1/balance" ? 200 : 400,
      headers: { "content-type": "application/json" },
    });
  });
  return {
    requests,
    plugin: stripe({
      apiKey: "sk_test_managed_remote",
      signingSecret: "whsec_managed_remote",
      stripeConfig: { httpClient, maxNetworkRetries: 0 },
    }),
  };
}
