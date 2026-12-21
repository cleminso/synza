/* Bind Stripe operations to the same Jazz app as native billing. */
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { Catalog, Notify } from "synza/provider";

import type { app } from "#jazz/bindings/jazz.generated.ts";

export interface StripeContext {
  readonly db: JazzDb;
  readonly tables: typeof app;
  readonly stripe: Stripe;
}

export interface WebhookContext extends StripeContext {
  readonly catalog: Catalog;
  readonly notify: Notify;
}
