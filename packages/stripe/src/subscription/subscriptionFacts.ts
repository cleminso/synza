import { Schema } from "effect";

/** Provider verification uses Stripe seconds; storage uses native timestamps. */
export type PreparedSource = {
  readonly operationId: string;
  readonly itemId: string;
  readonly priceId: string;
  readonly invoiceId?: string | undefined;
  readonly periodStartsAt: number;
  readonly boundary: number;
  readonly billingCycleAnchor: number;
};
export type AppliedTerms = {
  readonly subscriptionItemId: string;
  readonly priceId: string;
};
/** Provider item observations are reduced to the exact applied item before storage. */
export type ItemPeriod = {
  readonly subscriptionItemId: string;
  readonly periodStartAt: string;
  readonly periodEndAt: string;
};

export type AppliedColumns = {
  readonly appliedSubscriptionItemId: string | null;
  readonly appliedPriceId: string | null;
};
export type PeriodColumns = {
  readonly currentPeriodStartAt: Date | null;
  readonly currentPeriodEndAt: Date | null;
};
export type PreparedSourceColumns = {
  readonly preparedSourceOperationId: string | null;
  readonly preparedSourceItemId: string | null;
  readonly preparedSourcePriceId: string | null;
  readonly preparedSourceInvoiceId: string | null;
  readonly preparedSourcePeriodStartsAt: Date | null;
  readonly preparedSourcePeriodEndsAt: Date | null;
  readonly preparedSourceBillingCycleAnchorAt: Date | null;
};

const invalid = () => new Error("Subscription facts are incomplete or invalid.");
const nonempty = Schema.is(Schema.NonEmptyString);
const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));

/** Stripe seconds must survive Date conversion without rounding or truncation. */
export function stripeSeconds(date: Date): number {
  const seconds = date instanceof Date ? date.getTime() / 1000 : NaN;
  if (!Number.isSafeInteger(seconds) || seconds < 0) throw invalid();
  return seconds;
}

export function stripeDate(seconds: number): Date {
  const date = new Date(seconds * 1000);
  if (stripeSeconds(date) !== seconds) throw invalid();
  return date;
}

export function readAppliedTerms(row: AppliedColumns, required: true): AppliedTerms;
export function readAppliedTerms(row: AppliedColumns, required?: false): AppliedTerms | null;
export function readAppliedTerms(row: AppliedColumns, required = false): AppliedTerms | null {
  if (row.appliedSubscriptionItemId === null && row.appliedPriceId === null) {
    if (required) throw invalid();
    return null;
  }
  if (!nonempty(row.appliedSubscriptionItemId) || !nonempty(row.appliedPriceId)) throw invalid();
  return { subscriptionItemId: row.appliedSubscriptionItemId, priceId: row.appliedPriceId };
}

export function readObservedPeriod(row: AppliedColumns & PeriodColumns) {
  const applied = readAppliedTerms(row);
  if (row.currentPeriodStartAt === null && row.currentPeriodEndAt === null) return null;
  if (
    !applied ||
    !(row.currentPeriodStartAt instanceof Date) ||
    !(row.currentPeriodEndAt instanceof Date) ||
    stripeSeconds(row.currentPeriodStartAt) >= stripeSeconds(row.currentPeriodEndAt)
  )
    throw invalid();
  return { periodStartAt: row.currentPeriodStartAt, periodEndAt: row.currentPeriodEndAt };
}

// @lat: [[stripeSchema#Stripe tables#Retained request context]]
// The numeric semantic value is used by existing provider verification, never stored as JSON.
export function readPreparedSource(row: PreparedSourceColumns, required: true): PreparedSource;
export function readPreparedSource(
  row: PreparedSourceColumns,
  required?: false,
): PreparedSource | undefined;
export function readPreparedSource(
  row: PreparedSourceColumns,
  required = false,
): PreparedSource | undefined {
  const fields = [
    row.preparedSourceOperationId,
    row.preparedSourceItemId,
    row.preparedSourcePriceId,
    row.preparedSourceInvoiceId,
    row.preparedSourcePeriodStartsAt,
    row.preparedSourcePeriodEndsAt,
    row.preparedSourceBillingCycleAnchorAt,
  ];
  if (fields.every((value) => value === null)) {
    if (required) throw invalid();
    return undefined;
  }
  if (
    !nonempty(row.preparedSourceOperationId) ||
    !isUuid(row.preparedSourceOperationId) ||
    !nonempty(row.preparedSourceItemId) ||
    !nonempty(row.preparedSourcePriceId) ||
    (row.preparedSourceInvoiceId !== null && !nonempty(row.preparedSourceInvoiceId)) ||
    !(row.preparedSourcePeriodStartsAt instanceof Date) ||
    !(row.preparedSourcePeriodEndsAt instanceof Date) ||
    !(row.preparedSourceBillingCycleAnchorAt instanceof Date)
  )
    throw invalid();
  const periodStartsAt = stripeSeconds(row.preparedSourcePeriodStartsAt);
  const boundary = stripeSeconds(row.preparedSourcePeriodEndsAt);
  const billingCycleAnchor = stripeSeconds(row.preparedSourceBillingCycleAnchorAt);
  if (periodStartsAt >= boundary || billingCycleAnchor > periodStartsAt) throw invalid();
  return {
    operationId: row.preparedSourceOperationId,
    itemId: row.preparedSourceItemId,
    priceId: row.preparedSourcePriceId,
    ...(row.preparedSourceInvoiceId === null ? {} : { invoiceId: row.preparedSourceInvoiceId }),
    periodStartsAt,
    boundary,
    billingCycleAnchor,
  };
}
