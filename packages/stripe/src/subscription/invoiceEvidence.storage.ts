import type { InvoiceProjection } from "#invoice/projection.storage.ts";

// @lat: [[stripeSchema#Stripe tables#Invoice summary]]
// Callers verify paid evidence before staging the projection in the assignment's
// transaction. The writer checks scoped identity and revision.
export type VerifiedInvoice = InvoiceProjection & {
  readonly status: "paid";
};
