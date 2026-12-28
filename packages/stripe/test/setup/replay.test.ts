import { assert, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";
import { afterEach, beforeEach, vi } from "vitest";

import { apiVersion } from "@synza/stripe";
import { createSynza } from "synza";
import { plan } from "synza/catalog";

import { stripeProvider } from "#setup/provider.ts";

import { stripeClient } from "../customer/client.ts";

const config = { account: "acct_test", webhookSecret: "whsec_local", livemode: false };
const url = "http://127.0.0.1:3000/synza/webhook";
const event = {
  id: "evt_sample",
  object: "event",
  type: "customer.updated",
  created: 1,
  data: { object: { id: "cus_1", object: "customer" } },
  api_version: apiVersion,
  livemode: false,
};

beforeEach(() => {
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_replay");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", config.webhookSecret);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function setup(snapshot: unknown = event, account = config.account, livemode = false) {
  const reads: string[] = [];
  const client = stripeClient((_, path) => {
    reads.push(path);
    return Response.json(path === "/v1/account" ? { id: account } : snapshot);
  });
  const provider = stripeProvider({ ...config, client, livemode });
  const prepareTestEvent = provider.development?.prepareTestEvent;
  if (!prepareTestEvent) throw Error("Expected Stripe test replay");
  return { client, prepareTestEvent, reads, provider };
}

// @lat: [[webhookDelivery#Local test replay]]
it.live("delivers an account-less event through normal signed ingress", () =>
  Effect.gen(function* () {
    const { client, provider, prepareTestEvent } = setup({ ...event, type: "charge.created" });
    const original = yield* Effect.promise(() => client.events.retrieve(event.id));
    vi.spyOn(client.events, "retrieve").mockResolvedValueOnce(original);
    const billing = createSynza({
      provider,
      plans: [plan({ id: "free" })],
      storage: { type: "memory" },
    });
    yield* Effect.addFinalizer(() => Effect.promise(() => billing.close()));
    const { body, headers } = Redacted.value(yield* prepareTestEvent(event.id));
    assert.isFalse(Object.hasOwn(original, "account"));
    const response = yield* Effect.promise(() =>
      billing.handler(
        new Request(url, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body,
        }),
      ),
    );
    assert.isTrue(response.ok);
    assert.deepStrictEqual(JSON.parse(body), {
      ...event,
      type: "charge.created",
      account: config.account,
    });
  }),
);

// @lat: [[webhookDelivery#Local test replay]]
it.effect("refuses invalid event IDs and credentials before retrieval", () =>
  Effect.gen(function* () {
    const { prepareTestEvent, reads } = setup();
    yield* Effect.flip(prepareTestEvent("../event"));
    vi.stubEnv("STRIPE_SECRET_KEY", "not-a-test-key");
    yield* Effect.flip(prepareTestEvent(event.id));
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_replay");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "wrong");
    yield* Effect.flip(prepareTestEvent(event.id));
    assert.isEmpty(reads);
  }),
);

it.effect("refuses a live provider and a different authenticated account", () =>
  Effect.gen(function* () {
    for (const live of [true, false]) {
      const { prepareTestEvent, reads } = setup(event, "acct_other", live);
      yield* Effect.flip(prepareTestEvent(event.id));
      assert.deepStrictEqual(reads, live ? [] : ["/v1/account"]);
    }
  }),
);

it.effect.each([
  { id: "evt_other" },
  { livemode: true },
  { account: "acct_other" },
  { context: "acct_other" },
  { api_version: "other" },
  { object: "other" },
  { data: null },
])("rejects an incompatible event %j", (override) =>
  Effect.gen(function* () {
    const { prepareTestEvent, reads } = setup({ ...event, ...override });
    yield* Effect.flip(prepareTestEvent(event.id));
    assert.deepStrictEqual(reads, ["/v1/account", "/v1/events/evt_sample"]);
  }),
);
