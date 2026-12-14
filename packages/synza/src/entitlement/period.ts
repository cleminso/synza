import { Data, Result } from "effect";

import type { SynzaPlanFeatureResetInterval } from "#jazz/bindings/jazz.generated.ts";

export class InvalidAllowancePeriod extends Data.TaggedError("InvalidAllowancePeriod") {}

const utcDay = (date: Date) => Math.floor(date.getTime() / 86_400_000);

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

// @lat: [[allowance#Stored period marker]]
export function firstResetAt(
  activatedAt: Date,
  interval: SynzaPlanFeatureResetInterval,
): Result.Result<Date, InvalidAllowancePeriod> {
  const resetAt = boundary(activatedAt, interval, 1);
  return resetAt > activatedAt
    ? Result.succeed(resetAt)
    : Result.fail(new InvalidAllowancePeriod());
}

// @lat: [[allowance#Stored period marker]]
export function currentPeriod(
  activatedAt: Date,
  interval: SynzaPlanFeatureResetInterval,
  nextResetAt: Date,
  now: Date,
): Result.Result<{ readonly resetAt: Date; readonly resetDue: boolean }, InvalidAllowancePeriod> {
  if (!(now >= activatedAt && nextResetAt > activatedAt)) {
    return Result.fail(new InvalidAllowancePeriod());
  }
  const storedIndex = boundaryIndex(activatedAt, interval, nextResetAt);
  if (boundary(activatedAt, interval, storedIndex).getTime() !== nextResetAt.getTime()) {
    return Result.fail(new InvalidAllowancePeriod());
  }

  const index = boundaryIndex(activatedAt, interval, now);
  const candidate = boundary(activatedAt, interval, index);
  const resetAt = candidate > now ? candidate : boundary(activatedAt, interval, index + 1);
  if (!(nextResetAt <= resetAt)) return Result.fail(new InvalidAllowancePeriod());
  return Result.succeed({ resetAt, resetDue: nextResetAt < resetAt });
}
