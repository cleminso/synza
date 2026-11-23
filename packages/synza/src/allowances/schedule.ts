import type { ResetInterval } from "../catalog/catalog.declarations.ts";

const dayMilliseconds = 86_400_000n;
const maximumDateMilliseconds = 8_640_000_000_000_000n;

function dateMilliseconds(value: Date): number {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new RangeError("Schedule instant must be a valid Date.");
  }
  return value.getTime();
}

function validateInterval(interval: ResetInterval): void {
  if (interval !== "day" && interval !== "week" && interval !== "month" && interval !== "year") {
    throw new RangeError("Reset interval must be day, week, month, or year.");
  }
}

function daysInMonth(year: number, month: number): number {
  if (month === 1) {
    return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  }
  return month === 3 || month === 5 || month === 8 || month === 10 ? 30 : 31;
}

// An unrepresentable future boundary is NaN, including one after the final Date.
function boundaryMilliseconds(anchor: Date, interval: ResetInterval, ordinal: bigint): number {
  if (interval === "day" || interval === "week") {
    const time =
      BigInt(anchor.getTime()) + ordinal * dayMilliseconds * (interval === "week" ? 7n : 1n);
    return time > maximumDateMilliseconds ? NaN : Number(time);
  }

  const months = BigInt(anchor.getUTCMonth()) + (interval === "month" ? ordinal : ordinal * 12n);
  const year = BigInt(anchor.getUTCFullYear()) + months / 12n;
  if (year > 275760n) return NaN;
  const month = Number(months % 12n);
  const boundary = new Date(anchor.getTime());
  // Set all calendar fields together. Intermediate dates can exceed Date's range.
  return boundary.setUTCFullYear(
    Number(year),
    month,
    Math.min(anchor.getUTCDate(), daysInMonth(Number(year), month)),
  );
}

// @lat: [[allowances#Renewal boundaries]]
// Compute from activation, not the last clamped boundary, to retain the anchor day.
export function boundaryAt(anchor: Date, interval: ResetInterval, ordinal: bigint): Date {
  dateMilliseconds(anchor);
  validateInterval(interval);
  if (typeof ordinal !== "bigint" || ordinal < 0n) {
    throw new RangeError("Period ordinal must be a nonnegative bigint.");
  }
  const time = boundaryMilliseconds(anchor, interval, ordinal);
  if (!Number.isFinite(time)) {
    throw new RangeError("Schedule boundary exceeds the Date range.");
  }
  return new Date(time);
}

// @lat: [[allowances#Renewal boundaries]]
// Ordinal zero starts at activation. A boundary belongs to the new period.
export function periodOrdinalAt(anchor: Date, interval: ResetInterval, at: Date): bigint {
  const anchorTime = dateMilliseconds(anchor);
  const atTime = dateMilliseconds(at);
  validateInterval(interval);
  if (atTime < anchorTime) {
    throw new RangeError("Schedule instant precedes activation.");
  }
  if (interval === "day" || interval === "week") {
    return (
      (BigInt(atTime) - BigInt(anchorTime)) / (dayMilliseconds * (interval === "week" ? 7n : 1n))
    );
  }

  const years = at.getUTCFullYear() - anchor.getUTCFullYear();
  const candidate = BigInt(
    interval === "year" ? years : years * 12 + at.getUTCMonth() - anchor.getUTCMonth(),
  );
  const time = boundaryMilliseconds(anchor, interval, candidate);
  // A clamped boundary can be later in this calendar month/year, or beyond Date.
  return !Number.isFinite(time) || time > atTime ? candidate - 1n : candidate;
}
