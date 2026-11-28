import type { Effect, Scope } from "effect";
import type { Jazz } from "jazz-tools/backend";
import { createSynza, type SynzaConfig } from "synza";
import { createSynza as createEffectSynza, type SynzaError } from "synza/effect";
import { stripe } from "../src/index.ts";
import { app } from "../test/fixtures/generatedHost/jazz.generated.ts";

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
  return {
    // @ts-expect-error Promise creation does not add a disposal method.
    dispose: billing.dispose,
    // @ts-expect-error Both configured surfaces require a string Customer ID.
    invalidCustomer: billing.upsertCustomer({ id: 42 }),
  };
}
