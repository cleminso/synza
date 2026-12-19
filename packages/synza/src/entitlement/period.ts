/* Calculate recurring allowance periods from the activation date. */
import { Data, Result } from "effect";

import type { SynzaPlanFeatureResetInterval } from "#jazz/bindings/jazz.generated.ts";

// @lat: [[allowance#Stored period marker]]
export function firstResetAt(
  activatedAt: Date,
  interval: SynzaPlanFeatureResetInterval,
): Result.Result<Date, InvalidAllowancePeriod> {
  const resetAt = boundary(activatedAt, interval, 1);
  return resetAt > activatedAt
    ? Result.succeed(resetAt)
    : Result.fail(
        new InvalidAllowancePeriod({
          field: "activatedAt",
          message: "Use an activation date with a representable first reset.",
        }),
      );
}

// @lat: [[allowance#Stored period marker]]
export function currentPeriod(
  activatedAt: Date,
  interval: SynzaPlanFeatureResetInterval,
  nextResetAt: Date,
  now: Date,
  entitlementId?: string,
): Result.Result<
  { readonly start: Date; readonly resetAt: Date; readonly resetDue: boolean },
  InvalidAllowancePeriod
> {
  const invalid = (field: PeriodField, message: string) =>
    Result.fail(new InvalidAllowancePeriod({ entitlementId, field, message }));
  if (Number.isNaN(activatedAt.getTime()))
    return invalid("activatedAt", "Restore the accepted activation date.");
  if (!(now >= activatedAt))
    return invalid("now", "Check the billing clock against the activation date.");
  const storedIndex = boundaryIndex(activatedAt, interval, nextResetAt);
  if (
    !(nextResetAt > activatedAt) ||
    boundary(activatedAt, interval, storedIndex).getTime() !== nextResetAt.getTime()
  ) {
    return invalid(
      "nextResetAt",
      "Restore the stored period's exact reset boundary after activation.",
    );
  }

  const index = boundaryIndex(activatedAt, interval, now);
  const candidate = boundary(activatedAt, interval, index);
  const upcoming = candidate > now;
  const resetAt = upcoming ? candidate : boundary(activatedAt, interval, index + 1);
  if (Number.isNaN(resetAt.getTime()))
    return invalid("now", "Check that the billing clock permits a representable next reset.");
  if (nextResetAt > resetAt)
    return invalid(
      "nextResetAt",
      "Stored period is ahead. Verify the billing clock before retrying. Do not rewind accounting.",
    );
  const start = upcoming ? boundary(activatedAt, interval, index - 1) : candidate;
  return Result.succeed({ start, resetAt, resetDue: nextResetAt < resetAt });
}

// @lat: [[entitlement#Reset recurring allowances]]
function boundary(anchor: Date, interval: SynzaPlanFeatureResetInterval, index: number) {
  const date = new Date(anchor);
  if (interval === "day" || interval === "week") {
    date.setUTCDate(anchor.getUTCDate() + index * (interval === "day" ? 1 : 7));
  } else {
    date.setUTCMonth(anchor.getUTCMonth() + index * (interval === "year" ? 12 : 1));
    // A missing day rolls into the following month. Day zero restores the intended month end.
    if (date.getUTCDate() !== anchor.getUTCDate()) date.setUTCDate(0);
  }
  return date;
}

function boundaryIndex(anchor: Date, interval: SynzaPlanFeatureResetInterval, date: Date) {
  switch (interval) {
    case "day":
      return utcDay(date) - utcDay(anchor);
    case "week":
      return Math.floor((utcDay(date) - utcDay(anchor)) / 7);
    case "month":
      return (
        (date.getUTCFullYear() - anchor.getUTCFullYear()) * 12 +
        date.getUTCMonth() -
        anchor.getUTCMonth()
      );
    case "year":
      return date.getUTCFullYear() - anchor.getUTCFullYear();
  }
}

const utcDay = (date: Date) => Math.floor(date.getTime() / 86_400_000);

type PeriodField = "activatedAt" | "nextResetAt" | "now";

export class InvalidAllowancePeriod extends Data.TaggedError("InvalidAllowancePeriod")<{
  entitlementId?: string;
  field: PeriodField;
  message: string;
}> {}
