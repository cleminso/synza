import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { AssignmentTables, SubscriptionTables } from "synza/subscription";

import type { StripeCustomerTables } from "#customers/association.ts";
import type { InvoiceProjectionTables } from "#invoices/projection.ts";
import type { PurchaseTables } from "#purchases/state.ts";

export type PurchaseExecutionConfig = {
  readonly db: JazzDb;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
};

export type PurchaseExecutionTables = PurchaseTables &
  AssignmentTables &
  StripeCustomerTables &
  InvoiceProjectionTables;

export type PaidPurchaseExecutionTables = PurchaseExecutionTables & SubscriptionTables;
