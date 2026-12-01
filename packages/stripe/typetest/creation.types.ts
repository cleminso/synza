import type { Effect, Scope } from "effect";
import type { Jazz } from "jazz-tools/backend";

import {
  createSynza,
  type SubscriptionSummary,
  type SynzaConfig,
  type SynzaStoreConfig,
} from "synza";
import { createSynza as createEffectSynza, type SynzaError } from "synza/effect";

import { stripe } from "#index.ts";

import { app } from "../test/fixtures/generatedHost/jazz.generated.ts";

// @lat: [[appEvents#Registration and payload]]
export function acceptsEnrichedCallbacks() {
  return {
    "customer.updated": async ({ payload }) => {
      const subscriptions: readonly SubscriptionSummary[] = payload.subscriptions;
      const customerId: string = payload.customerId;
      void subscriptions;
      void customerId;
      // @ts-expect-error Subscription summaries are readonly.
      payload.subscriptions.push(payload.subscriptions[0]!);
      // @ts-expect-error Callback summaries do not expose storage identities.
      void payload.subscriptions[0]!.planVersionId;
    },
    "*": ({ event }) => {
      const subscriptions: readonly SubscriptionSummary[] = event.payload.subscriptions;
      const name: "customer.updated" = event.name;
      void subscriptions;
      void name;
    },
  } satisfies NonNullable<SynzaConfig["on"]>;
}

// @lat: [[setup#Integration configuration and lifecycle#Plugin configuration]]
// Compile actual public factories and generated bindings without executing startup.
export function acceptsGeneratedBillingApp(storage: Jazz) {
  const configuration = {
    plans: [],
    plugins: [stripe({ apiKey: "sk_test_types", signingSecret: "whsec_types" })],
  } satisfies SynzaConfig;
  const options = { ...configuration, storage, app };
  const scoped: Effect.Effect<unknown, SynzaError, Scope.Scope> = createEffectSynza(options);
  return { promise: createSynza(options), scoped };
}

export function rejectsMetadataWithoutHandles(storage: Jazz) {
  return createSynza({
    storage,
    // @ts-expect-error Native schema metadata alone does not provide billing handles.
    app: { wasmSchema: app.wasmSchema },
    plans: [],
    plugins: [stripe({ apiKey: "sk_test_types", signingSecret: "whsec_types" })],
  });
}

export function rejectsPublicControls(billing: Awaited<ReturnType<typeof createSynza>>) {
  const closing: Promise<void> = billing.close();
  void closing;
  return {
    // @ts-expect-error close is the only Promise disposal method.
    dispose: billing.dispose,
    // @ts-expect-error Both configured surfaces require a string Customer ID.
    invalidCustomer: billing.upsertCustomer({ id: 42 }),
  };
}

// @lat: [[setup#Integration configuration and lifecycle#Storage and platform configuration]]
export function acceptsManagedStorage() {
  const configuration = {
    plans: [],
    plugins: [stripe({ apiKey: "sk_test_types", signingSecret: "whsec_types" })],
  } satisfies SynzaConfig;
  const storage = { type: "memory" } satisfies SynzaStoreConfig;
  const scoped: Effect.Effect<unknown, SynzaError, Scope.Scope> = createEffectSynza({
    ...configuration,
    storage,
  });
  return {
    scoped,
    promise: createSynza({ ...configuration, storage }),
    sqlite: createSynza({
      ...configuration,
      storage: { type: "sqlite", path: "./billing", blobs: "sqlite" },
    }),
    remote: createSynza({
      ...configuration,
      storage: {
        type: "remote",
        url: "https://core.example.com",
        appId: "billing",
        backendCredential: async () => "credential",
      },
    }),
  };
}

export function rejectsInvalidManagedStorage() {
  const configuration = {
    plans: [],
    plugins: [stripe({ apiKey: "sk_test_types", signingSecret: "whsec_types" })],
  };
  // @ts-expect-error SQLite requires its durable directory.
  void createSynza({ ...configuration, storage: { type: "sqlite" } });
  void createSynza({
    ...configuration,
    // @ts-expect-error Remote storage requires a native credential.
    storage: { type: "remote", url: "https://core.example.com", appId: "billing" },
  });
  // @ts-expect-error A managed store uses its package-owned app.
  void createSynza({ ...configuration, storage: { type: "memory" }, app });
  // @ts-expect-error Memory storage has no caller-selected app identity.
  void createSynza({ ...configuration, storage: { type: "memory", appId: "billing" } });
  void createSynza({
    ...configuration,
    // @ts-expect-error Vercel managed storage remains deferred.
    storage: { type: "vercel", namespace: "billing", region: "iad1" },
  });
}

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
export function acceptsPromiseHostShutdown() {
  const configuration = {
    plans: [],
    plugins: [stripe({ apiKey: "sk_test_types", signingSecret: "whsec_types" })],
  } satisfies SynzaConfig;
  const promise = createSynza({
    ...configuration,
    storage: { type: "memory" },
    onShutdown: (shutdown) => {
      const callback: () => Promise<void> = shutdown;
      void callback;
      return () => {};
    },
  });
  void createEffectSynza({
    ...configuration,
    storage: { type: "memory" },
    // @ts-expect-error Effect callers own the scope, not a second host registration.
    onShutdown: () => {},
  });
  void createSynza({
    ...configuration,
    storage: { type: "memory" },
    // @ts-expect-error Registration is synchronous; the host awaits the callback at shutdown.
    onShutdown: async () => {},
  });
  return promise;
}
