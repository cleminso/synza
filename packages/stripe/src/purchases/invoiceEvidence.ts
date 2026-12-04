import type { InvoiceProjection } from "#invoices/projection.ts";

// @lat: [[stripeSchema#Stripe tables#Invoice summary]]
// Callers verify paid evidence before staging the projection in the assignment's
// transaction. The writer checks scoped identity and revision.
export type VerifiedInvoice = InvoiceProjection & {
  readonly status: "paid";
};
