import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { AssignmentTables, SubscriptionTables } from "synza/subscription";

import type { StripeCustomerTables } from "#customer/customer.storage.ts";
import type { InvoiceProjectionTables } from "#invoice/projection.storage.ts";

import type { PurchaseTables } from "./purchase.storage.ts";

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
