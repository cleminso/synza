import { assert, it } from "@effect/vitest";
import { Result } from "effect";

import { currentPeriod, firstResetAt } from "#entitlement/period.ts";

const at = (day: string) => new Date(`${day}T23:45:12.345Z`);
const january = at("2024-01-31");
const february = at("2024-02-29");
const march = at("2024-03-31");

// @lat: [[entitlement#Reset recurring allowances]]
it("keeps the stored period until the exact clamped boundary, then restores the anchor day", () => {
  const before = new Date(february.getTime() - 1);
  assert.deepStrictEqual(Result.getOrThrow(currentPeriod(january, "month", february, before)), {
    start: january,
    resetAt: february,
    resetDue: false,
  });
  assert.deepStrictEqual(Result.getOrThrow(currentPeriod(january, "month", february, february)), {
    start: february,
    resetAt: march,
    resetDue: true,
  });
  assert.deepStrictEqual(Result.getOrThrow(currentPeriod(january, "month", march, february)), {
    start: february,
    resetAt: march,
    resetDue: false,
  });
});

// @lat: [[entitlement#Reset recurring allowances]]
it("skips missed years and returns to leap day", () => {
  const period = currentPeriod(february, "year", at("2025-02-28"), at("2028-02-28"));
  assert.deepStrictEqual(Result.getOrThrow(period), {
    start: at("2027-02-28"),
    resetAt: at("2028-02-29"),
    resetDue: true,
  });
});

// @lat: [[entitlement#Reset recurring allowances]]
it("uses one and seven UTC days from activation across missed periods", () => {
  const now = at("2024-03-13");
  const daily = currentPeriod(january, "day", at("2024-02-01"), now);
  const weekly = currentPeriod(january, "week", at("2024-02-07"), now);
  assert.deepStrictEqual(Result.getOrThrow(daily), {
    start: now,
    resetAt: at("2024-03-14"),
    resetDue: true,
  });
  assert.deepStrictEqual(Result.getOrThrow(weekly), {
    start: now,
    resetAt: at("2024-03-20"),
    resetDue: true,
  });
});

// @lat: [[allowance#Stored period marker]]
it("rejects noncanonical, pre-activation and period-ahead markers", () => {
  for (const marker of [
    at("2023-12-31"),
    january,
    new Date(february.getTime() - 1),
    at("2024-03-29"),
    at("2024-04-30"),
  ]) {
    assert.isTrue(Result.isFailure(currentPeriod(january, "month", marker, february)));
  }
});

// @lat: [[allowance#Stored period marker]]
it("rejects invalid dates, clock rollback before activation and unrepresentable ends", () => {
  const invalid = new Date(NaN);
  const last = new Date(8_640_000_000_000_000);
  for (const result of [
    currentPeriod(invalid, "month", february, march),
    currentPeriod(january, "month", invalid, march),
    currentPeriod(january, "month", february, invalid),
    currentPeriod(january, "month", february, at("2024-01-30")),
    currentPeriod(january, "month", february, last),
  ]) {
    assert.isTrue(Result.isFailure(result));
  }
  assert.isTrue(Result.isFailure(firstResetAt(last, "day")));
});
