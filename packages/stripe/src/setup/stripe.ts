/* Register Stripe as the payment provider with its billing tables. */
import type { SynzaPlugin } from "synza/plugin";

import { stripeTables } from "#jazz/stripe.schema.ts";

export interface StripePlugin extends SynzaPlugin {
  readonly id: "stripe";
  readonly payment: true;
}

// @lat: [[runtime#Integration configuration and lifecycle#Plugin configuration]]
export function stripe(): StripePlugin {
  return { id: "stripe", payment: true, tables: stripeTables };
}
