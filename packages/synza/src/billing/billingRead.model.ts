import type { Effect } from "effect";
import type { JazzTransaction } from "jazz-tools/effect";
import type { SynzaError } from "../error/synzaError.ts";

export type Page<A> = {
  readonly data: readonly A[];
  readonly total: number;
  readonly hasMore: boolean;
  readonly limit: number;
  readonly offset: number;
};

export type SubscriptionObservation = {
  readonly billingStatus: string | null;
  readonly currentPeriodStart: Date | null;
  readonly currentPeriodEnd: Date | null;
  readonly cancelAtPeriodEnd: boolean | null;
};

export type InvoicePaymentSummary = {
  readonly invoicePaymentId: string;
  readonly paymentType: "payment_intent" | "charge" | "payment_record";
  readonly paymentId: string;
  readonly status: "open" | "paid" | "canceled";
  readonly amountPaid: bigint | null;
};

export type InvoiceSummary = {
  readonly invoiceId: string;
  readonly number: string | null;
  readonly description: string | null;
  readonly hostedUrl: string | null;
  readonly createdAt: Date;
  readonly periodStartAt: Date;
  readonly periodEndAt: Date;
  readonly status: "draft" | "open" | "paid" | "uncollectible" | "void" | null;
  readonly currency: string;
  readonly total: bigint;
  readonly amountPaid: bigint;
  readonly amountRemaining: bigint;
  readonly paymentSummaries: readonly InvoicePaymentSummary[] | null;
};

export type PaymentMethodSummary = {
  readonly paymentMethodId: string;
  readonly type: string;
  readonly cardBrand: string | null;
  readonly cardLast4: string | null;
  readonly cardExpMonth: number | null;
  readonly cardExpYear: number | null;
};

// @lat: [[billingReads#Shared contracts]]
// These capabilities read accepted local facts inside the caller's transaction.
// They neither refresh the provider nor accept billing decisions.
export type BillingReads = {
  readonly subscriptions: (
    tx: JazzTransaction,
    customerRowId: string,
    assignments: readonly { readonly id: string; readonly planVersionId: string }[],
  ) => Effect.Effect<ReadonlyMap<string, SubscriptionObservation>, SynzaError>;
  readonly invoices: (
    tx: JazzTransaction,
    customerRowId: string,
  ) => Effect.Effect<readonly InvoiceSummary[], SynzaError>;
  readonly paymentMethods: (
    tx: JazzTransaction,
    customerRowId: string,
  ) => Effect.Effect<readonly PaymentMethodSummary[], SynzaError>;
};
