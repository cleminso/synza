import type Stripe from "stripe";
import { SynzaError } from "synza/effect";
import type { BillingApp, SynzaPlugin } from "../../../synza/src/setup/synza.plugin.ts";
import { stripeTables } from "../jazz/stripe.schema.ts";
import { prepareStripeBilling, type StripeBillingOptions } from "./stripe.runtime.ts";

// @lat: [[setup#Integration configuration and lifecycle#Plugin configuration]]
// Capture declarations only. Destination checks and all provider work happen at startup.
export function stripe(options: {
  readonly apiKey: string;
  readonly signingSecret: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
}): SynzaPlugin {
  if (
    typeof options.apiKey !== "string" ||
    !options.apiKey.trim() ||
    typeof options.signingSecret !== "string" ||
    !options.signingSecret.trim()
  ) {
    throw new SynzaError({
      code: "INVALID_INPUT",
      message: "Stripe requires an API key and webhook signing secret.",
    });
  }
  const captured = {
    apiKey: options.apiKey,
    signingSecret: options.signingSecret,
    stripeConfig: options.stripeConfig ? { ...options.stripeConfig } : undefined,
  };
  return {
    id: "stripe",
    tables: stripeTables,
    payment: {
      loadApp: async () => {
        const [{ app }, { default: permissions }] = await Promise.all([
          import("../jazz/managed-app/jazz.generated.ts"),
          import("../jazz/managed-app/jazz.permissions.json", { with: { type: "json" } }),
        ]);
        return { app, permissions };
      },
      prepare: (context) =>
        prepareStripeBilling({
          ...captured,
          db: context.db,
          // Core validated this plugin's definitions and generated handles before preparation.
          tables: context.app as BillingApp & StripeBillingOptions["tables"],
          on: context.on,
        }),
    },
  };
}
