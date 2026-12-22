/* Interpret normalized prices and compare their billing intervals. */
import { Option, Schema } from "effect";

export function sameIntervalAndCount(a: BillingChoice, b: BillingChoice) {
  return a.interval === b.interval && a.intervalCount === b.intervalCount;
}

export type BillingChoice =
  | { readonly interval: "once"; readonly intervalCount?: never }
  | BillingCycle;

export type BillingCycle = { readonly interval: "month" | "year"; readonly intervalCount: number };

// @lat: [[catalog#Set prices and billing cycles]]
export function getOneTimePrice(prices: unknown) {
  if (isPriceList(prices) && prices.length === 1 && prices[0].interval === "once")
    return Option.some(prices[0]);
  return Option.none();
}

const AmountCents = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,7}$/));
const RecurringInterval = Schema.Literals(["month", "year"]);
export const Price = Schema.Union([
  Schema.Struct({
    amountCents: AmountCents,
    interval: Schema.Literal("once"),
    intervalCount: Schema.optional(Schema.Never),
  }),
  Schema.Struct({
    amountCents: AmountCents,
    interval: RecurringInterval,
    intervalCount: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
]);
export type Price = typeof Price.Type;
export const isPriceList = Schema.is(Schema.Array(Price));

export type PriceInput = { readonly amount: number } & (
  | { readonly interval?: "once"; readonly intervalCount?: never }
  | { readonly interval: typeof RecurringInterval.Type; readonly intervalCount?: number }
);
