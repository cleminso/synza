/* Bind Stripe operations to the same Jazz app as native billing. */
import type { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { app } from "#jazz/bindings/jazz.generated.ts";

export interface StripeContext {
  readonly db: JazzDb;
  readonly tables: typeof app;
  readonly stripe: Stripe;
  readonly notify?: (customerId: string) => Effect.Effect<void>;
}
