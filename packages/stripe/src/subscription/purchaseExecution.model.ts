import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import type { AssignmentTables, SubscriptionTables } from "synza/subscription";

import type { StripeCustomerTables } from "#customer/customer.storage.ts";

import type { InvoiceEvidenceTables } from "./invoiceEvidence.storage.ts";
import type { PurchaseTables } from "./purchase.storage.ts";

export type PurchaseExecutionConfig = {
  readonly db: JazzDb;
  readonly apiKey: string;
  readonly stripeConfig?: Stripe.StripeConfig | undefined;
};

export type PurchaseExecutionTables = PurchaseTables &
  AssignmentTables &
  StripeCustomerTables &
  InvoiceEvidenceTables;

type SourceInvoice = { id: string; invoiceId: string; customerId: string; lineEvidence: unknown };

// Keep this query capability first: intersection order controls tx.all row inference.
export type PaidPurchaseExecutionTables = {
  synza_stripe_invoice: TableProxy<SourceInvoice, unknown> & {
    where(filter: { customerId: string }): QueryBuilder<SourceInvoice>;
  };
} & PurchaseExecutionTables &
  SubscriptionTables;
