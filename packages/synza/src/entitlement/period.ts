/* Locate the current allowance period on the original UTC activation schedule. */
import { Data, Result } from "effect";

import type { SynzaEntitlementResetInterval as Interval } from "#jazz/bindings/jazz.generated.ts";

// @lat: [[entitlement#Reset recurring allowances]]
export function firstResetAt(anchor: Date, interval: Interval) {
  const end = boundary(anchor, interval, 1);
  if (end > anchor) return Result.succeed(end);
  return Result.fail(
    new InvalidAllowancePeriod({
      field: "activatedAt",
      message: "The first reset is outside the supported date range.",
    }),
  );
}

// @lat: [[allowance#Stored period marker]]
export function currentPeriod(
  anchor: Date,
  interval: Interval,
  storedEnd: Date,
  now: Date,
  entitlementId?: string,
) {
  if (!(now >= anchor))
    return Result.fail(
      new InvalidAllowancePeriod({
        entitlementId,
        field: "now",
        message: "Check the billing clock and activation date.",
      }),
    );
  const stored = offset(anchor, interval, storedEnd);
  if (!(stored > 0) || +boundary(anchor, interval, stored) !== +storedEnd)
    return Result.fail(
      new InvalidAllowancePeriod({
        entitlementId,
        field: "nextResetAt",
        message: "Restore a reset boundary on the activation schedule.",
      }),
    );

  let index = offset(anchor, interval, now);
  if (boundary(anchor, interval, index) > now) index--;
  const resetAt = boundary(anchor, interval, index + 1);
  if (!(resetAt > now) || storedEnd > resetAt)
    return Result.fail(
      new InvalidAllowancePeriod({
        entitlementId,
        field: "nextResetAt",
        message: "Check the billing clock. Do not rewind the stored period.",
      }),
    );
  return Result.succeed({
    start: boundary(anchor, interval, index),
    resetAt,
    resetDue: storedEnd < resetAt,
  });
}

function offset(anchor: Date, interval: Interval, date: Date) {
  const years = date.getUTCFullYear() - anchor.getUTCFullYear();
  switch (interval) {
    case "year":
      return years;
    case "month":
      return years * 12 + date.getUTCMonth() - anchor.getUTCMonth();
    case "day":
      return Math.floor((+date - +anchor) / 86_400_000);
    case "week":
      return Math.floor((+date - +anchor) / 604_800_000);
  }
}

function boundary(anchor: Date, interval: Interval, index: number) {
  const date = new Date(anchor);
  if (interval === "day" || interval === "week") {
    date.setUTCDate(anchor.getUTCDate() + index * (interval === "week" ? 7 : 1));
  } else {
    date.setUTCMonth(anchor.getUTCMonth() + index * (interval === "year" ? 12 : 1));
    // Calendar overflow lands in the next month. Clamp only this boundary.
    if (date.getUTCDate() !== anchor.getUTCDate()) date.setUTCDate(0);
  }
  return date;
}

export class InvalidAllowancePeriod extends Data.TaggedError("InvalidAllowancePeriod")<{
  entitlementId?: string | undefined;
  field: "activatedAt" | "now" | "nextResetAt";
  message: string;
}> {}
