import { Effect } from "effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";

import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import { amount, completeListEffect, resourceId, signedAmount } from "#internal/stripeResource.ts";
import type { PaymentSummary } from "#jazz/stripe.payloads.ts";

const unknownOutcome = () =>
  new SynzaError({
    code: "OUTCOME_UNKNOWN",
    message: "Stripe did not establish qualifying subscription activation evidence.",
  });

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw unknownOutcome();
}

function verifyCardReceipt(
  charge: Stripe.Charge,
  customerId: string,
  currency: string,
  livemode: boolean,
  allocation: bigint,
) {
  requireEvidence(
    charge.livemode === livemode &&
      resourceId(charge.customer) === customerId &&
      charge.currency === currency &&
      charge.status === "succeeded" &&
      charge.paid === true &&
      charge.captured === true &&
      charge.payment_method_details?.type === "card" &&
      charge.disputed === false &&
      charge.refunded === false &&
      amount(charge.amount_refunded) === 0n &&
      amount(charge.amount_captured) >= allocation,
  );
}

// @lat: [[subscriptions#Qualifying settlement]]
// @lat: [[stripe#Payment coverage evidence]]
// Only settlement is shared. Callers retain their own invoice and line predicates.
export const verifyInvoiceSettlement = Effect.fnUntraced(function* (options: {
  readonly stripe: Stripe;
  readonly invoice: Stripe.Invoice;
  readonly stripeCustomerId: string;
  readonly currency: string;
  readonly livemode: boolean;
  readonly total: bigint;
  readonly discountAmount: bigint;
  /** Already deducted from total; the caller verifies its native source provenance. */
  readonly creditedProrationAmount?: bigint | undefined;
}): Effect.fn.Return<PaymentSummary[], SynzaError> {
  const { stripe, invoice, stripeCustomerId, currency, livemode, total, discountAmount } = options;
  const creditedProrationAmount = options.creditedProrationAmount ?? 0n;
  const invoiceId = yield* Effect.try({
    try: () => {
      requireEvidence(creditedProrationAmount >= 0n);
      return invoice.id;
    },
    catch: unknownOutcome,
  });
  const requestOptions = stripeRequestOptions;
  const balanceTransactions = yield* completeListEffect(() =>
    stripe.customers.listBalanceTransactions(stripeCustomerId, { limit: 100 }, requestOptions),
  );
  const balanceCredit = yield* Effect.try({
    try: () => {
      let balanceCredit = 0n;
      for (const transaction of balanceTransactions) {
        requireEvidence(
          resourceId(transaction.customer) === stripeCustomerId &&
            transaction.livemode === livemode,
        );
        if (resourceId(transaction.invoice) !== invoiceId) continue;
        requireEvidence(
          transaction.currency === currency && transaction.type === "applied_to_invoice",
        );
        balanceCredit += amount(transaction.amount);
      }
      // A positive starting balance is older debt, not this invoice's obligation.
      const startingBalance = signedAmount(invoice.starting_balance);
      requireEvidence(
        startingBalance <= 0n &&
          balanceCredit <= -startingBalance &&
          invoice.ending_balance !== null &&
          signedAmount(invoice.ending_balance) === startingBalance + balanceCredit,
      );
      return balanceCredit;
    },
    catch: unknownOutcome,
  });
  const creditNotes = yield* completeListEffect(() =>
    stripe.creditNotes.list({ invoice: invoiceId, limit: 100 }, requestOptions),
  );
  const appliedCredit = yield* Effect.try({
    try: () => {
      let prePaymentCredit = 0n;
      for (const note of creditNotes) {
        requireEvidence(
          resourceId(note.invoice) === invoiceId &&
            resourceId(note.customer) === stripeCustomerId &&
            note.livemode === livemode &&
            note.currency === currency,
        );
        if (note.status === "void") continue;
        requireEvidence(
          note.status === "issued" &&
            amount(note.post_payment_amount) === 0n &&
            amount(note.out_of_band_amount ?? 0) === 0n &&
            note.refunds.length === 0 &&
            note.customer_balance_transaction === null,
        );
        const value = amount(note.pre_payment_amount);
        requireEvidence(value === amount(note.total));
        prePaymentCredit += value;
      }
      requireEvidence(
        prePaymentCredit === amount(invoice.pre_payment_credit_notes_amount) &&
          amount(invoice.post_payment_credit_notes_amount) === 0n,
      );
      return balanceCredit + prePaymentCredit;
    },
    catch: unknownOutcome,
  });
  const invoicePayments = yield* completeListEffect(() =>
    stripe.invoicePayments.list({ invoice: invoiceId, limit: 100 }, requestOptions),
  );
  let paid = 0n;
  const receiptIds = new Set<string>();
  const paymentSummaries: PaymentSummary[] = [];
  for (const payment of invoicePayments) {
    const allocation = yield* Effect.try({
      try: () => {
        requireEvidence(
          resourceId(payment.invoice) === invoiceId &&
            payment.currency === currency &&
            payment.livemode === livemode,
        );
        requireEvidence(
          payment.status === "paid" || payment.status === "open" || payment.status === "canceled",
        );
        const paymentId = resourceId(
          payment.payment.type === "payment_intent"
            ? payment.payment.payment_intent
            : payment.payment.type === "charge"
              ? payment.payment.charge
              : payment.payment.payment_record,
        );
        requireEvidence(paymentId);
        paymentSummaries.push({
          invoicePaymentId: payment.id,
          paymentType: payment.payment.type,
          paymentId,
          status:
            payment.status === "paid" ? "paid" : payment.status === "open" ? "open" : "canceled",
          amountPaid: payment.amount_paid === null ? null : amount(payment.amount_paid).toString(),
        });
        if (payment.status === "open" || payment.status === "canceled") return undefined;
        const allocation = amount(payment.amount_paid);
        requireEvidence(allocation > 0n && allocation <= amount(payment.amount_requested));
        return allocation;
      },
      catch: unknownOutcome,
    });
    if (allocation === undefined) continue;
    const paymentIntentId = yield* Effect.try({
      try: () => {
        if (payment.payment.type !== "payment_intent") return undefined;
        const id = resourceId(payment.payment.payment_intent);
        requireEvidence(id);
        return id;
      },
      catch: unknownOutcome,
    });
    let chargeId: string;
    if (paymentIntentId) {
      const intent = yield* Effect.tryPromise({
        try: () => stripe.paymentIntents.retrieve(paymentIntentId, {}, requestOptions),
        catch: unknownOutcome,
      });
      chargeId = yield* Effect.try({
        try: () => {
          requireEvidence(
            intent.id === paymentIntentId &&
              intent.livemode === livemode &&
              resourceId(intent.customer) === stripeCustomerId &&
              intent.currency === currency &&
              intent.status === "succeeded" &&
              amount(intent.amount_received) >= allocation,
          );
          const id = resourceId(intent.latest_charge);
          requireEvidence(id && !receiptIds.has(id));
          return id;
        },
        catch: unknownOutcome,
      });
    } else {
      chargeId = yield* Effect.try({
        try: () => {
          requireEvidence(payment.payment.type === "charge");
          const id = resourceId(payment.payment.charge);
          requireEvidence(id && !receiptIds.has(id));
          return id;
        },
        catch: unknownOutcome,
      });
    }
    const charge = yield* Effect.tryPromise({
      try: () => stripe.charges.retrieve(chargeId, {}, requestOptions),
      catch: unknownOutcome,
    });
    yield* Effect.try({
      try: () => {
        requireEvidence(
          charge.id === chargeId &&
            (paymentIntentId
              ? resourceId(charge.payment_intent) === paymentIntentId
              : charge.payment_intent === null),
        );
        verifyCardReceipt(charge, stripeCustomerId, currency, livemode, allocation);
        receiptIds.add(chargeId);
        paid += allocation;
      },
      catch: unknownOutcome,
    });
  }
  return yield* Effect.try({
    try: () => {
      requireEvidence(
        paid === amount(invoice.amount_paid) &&
          paid === amount(invoice.amount_due) &&
          paid + appliedCredit === total &&
          (paid > 0n || appliedCredit > 0n || discountAmount > 0n || creditedProrationAmount > 0n),
      );
      return paymentSummaries;
    },
    catch: unknownOutcome,
  });
});
