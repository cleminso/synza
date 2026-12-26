/* Convert declared prices to exact cents and identify billing choices. */
import { BigDecimal, Option, Schema } from "effect";

// @lat: [[catalog#Set prices and billing cycles]]
export const BillingCycle = Schema.Struct({
  interval: Schema.Literals(["month", "year"]),
  intervalCount: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type BillingCycle = typeof BillingCycle.Type;
export type BillingInterval = typeof BillingCycle.fields.interval.Type;

export type BillingChoice =
  | BillingCycle
  | { readonly interval: "once"; readonly intervalCount?: never };

export type PriceInput = { readonly amount: number } & (
  | { readonly interval?: "once"; readonly intervalCount?: never }
  | { readonly interval: BillingInterval; readonly intervalCount?: number }
);

const amountCents = Schema.String.check(Schema.isPattern(/^[1-9]\d{0,7}$/));
export const Price = Schema.Union([
  Schema.Struct({
    amountCents,
    interval: Schema.Literal("once"),
    intervalCount: Schema.optional(Schema.Never),
  }),
  Schema.Struct({
    amountCents,
    ...BillingCycle.fields,
  }),
]);
export type Price = typeof Price.Type;

export const isPriceList = Schema.is(Schema.Array(Price));

const amount = Schema.decodeSync(
  Schema.Finite.check(Schema.isBetween({ minimum: 0.005, maximum: 999999.99 })),
);

// @lat: [[catalog#Set prices and billing cycles]]
export function normalizePrice(input: PriceInput): Price {
  const value = BigDecimal.fromNumberUnsafe(amount(input.amount));
  const rounded = BigDecimal.round(value, { scale: 2, mode: "half-ceil" });
  const cents = BigDecimal.scale(rounded, 2).value.toString();

  const { interval = "once", intervalCount } = input;
  if (interval === "once") {
    if (intervalCount !== undefined) throw new Error("Unexpected intervalCount on one-time price");
    return { interval, amountCents: cents };
  }

  return {
    interval,
    intervalCount: intervalCount === undefined ? 1 : intervalCount,
    amountCents: cents,
  };
}

export function getOneTimePrice(prices: unknown) {
  return isPriceList(prices) && prices.length === 1 && prices[0].interval === "once"
    ? Option.some(prices[0])
    : Option.none();
}

export function sameCycle(a: BillingChoice, b: BillingChoice) {
  return a.interval === b.interval && a.intervalCount === b.intervalCount;
}
