import type { Effect } from "effect";

import type {
  createSynza,
  CustomerSummary,
  InvoiceSummary,
  Page,
  PaymentMethodSummary,
} from "synza";
import type {
  createSynza as createEffectSynza,
  SynzaError,
  CustomerSummary as EffectCustomerSummary,
  InvoiceSummary as EffectInvoiceSummary,
} from "synza/effect";

// @lat: [[billingReads#Shared contracts]]
// Both configured surfaces expose the same public values and native quantities.
export function acceptsConfiguredReads(
  promise: Awaited<ReturnType<typeof createSynza>>,
  effects: Effect.Success<ReturnType<typeof createEffectSynza>>,
) {
  const customer: Promise<CustomerSummary | null> = promise.getCustomer({ id: "customer" });
  const customers: Promise<Page<CustomerSummary>> = promise.listCustomers({ planIds: ["pro"] });
  const invoices: Promise<Page<InvoiceSummary>> = promise.listInvoices({ customerId: "customer" });
  const methods: Promise<Page<PaymentMethodSummary>> = promise.listPaymentMethods({
    customerId: "customer",
  });
  const effectCustomer: Effect.Effect<EffectCustomerSummary | null, SynzaError> =
    effects.getCustomer({ id: "customer" });
  const effectInvoices: Effect.Effect<
    Page<EffectInvoiceSummary>,
    SynzaError
  > = effects.listInvoices({ customerId: "customer" });
  return { customer, customers, invoices, methods, effectCustomer, effectInvoices };
}

export function rejectsInvalidReadInputs(billing: Awaited<ReturnType<typeof createSynza>>) {
  return {
    // @ts-expect-error Trusted Customer get uses an explicit public ID.
    customer: billing.getCustomer({ id: 42 }),
    // @ts-expect-error Financial reads require a Customer ID.
    invoices: billing.listInvoices({ limit: 10 }),
    // @ts-expect-error Plan filtering uses logical Plan identifiers.
    customers: billing.listCustomers({ planIds: [42] }),
  };
}

export function rejectsInvoiceAllocations(
  invoice: InvoiceSummary,
  effectInvoice: EffectInvoiceSummary,
) {
  return {
    // @ts-expect-error Allocation summaries are not part of the basic invoice API.
    promise: invoice.paymentSummaries,
    // @ts-expect-error Both surfaces expose the same basic invoice API.
    effect: effectInvoice.paymentSummaries,
  };
}
