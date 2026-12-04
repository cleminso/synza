import { Schema } from "effect";
import { JazzError, JazzWriteRejected } from "jazz-tools/effect";

import type { ResetInterval } from "#catalog/declarations.ts";
import { CustomerError, CustomerIdSchema } from "#customers/profile.ts";
import { SynzaError } from "#errors/synzaError.ts";

import type { Assignment, Entitlement, Inclusion } from "./evaluate.ts";

const isValidDate = Schema.is(Schema.Date);

// @lat: [[storage#Quantity bounds and verification]]
export const nonnegativeCounter = Schema.decodeSync(
  Schema.BigInt.check(Schema.isBetweenBigInt({ minimum: 0n, maximum: (1n << 63n) - 1n })),
);

// @lat: [[customers#Public Customer ID]]
// Preserve exact Unicode scalar IDs, excluding controls and unpaired surrogates.
const Id = Schema.NonEmptyString.check(Schema.isPattern(/^(?!.*[\p{Cc}\p{Cs}])/su));
// @lat: [[allowances#Quantity accounting]]
const Quantity = Schema.optional(Schema.Int.check(Schema.isGreaterThan(0)));
export const CheckInputSchema = Schema.Struct({
  customerId: CustomerIdSchema,
  featureId: Id,
  required: Quantity,
});
export const ReportInputSchema = Schema.Struct({
  customerId: CustomerIdSchema,
  featureId: Id,
  attemptId: Id,
  amount: Quantity,
});
export type CheckInput = typeof CheckInputSchema.Encoded;
export type ReportInput = typeof ReportInputSchema.Encoded;
export type CheckResult = {
  readonly allowed: boolean;
  readonly balance: { readonly remaining: bigint } | null;
};
export type ReportResult = { readonly success: boolean; readonly consumed: bigint };

// @lat: [[allowances#Safety requirements]]
// Only new allocations use these fields. Reentry must retain the existing period.
export function initialMeteredAllowance(activationAt: Date) {
  return {
    baseConsumed: 0n,
    anchorAt: activationAt,
    periodOrdinal: 0n,
    periodGranted: true,
  };
}

export function checkAllowance(
  evaluated: {
    readonly booleanAccess: boolean;
    readonly allocations: readonly MeteredAllowance[];
  },
  kind: "boolean" | "metered",
  required: bigint,
): CheckResult {
  if (kind === "boolean") return { allowed: evaluated.booleanAccess, balance: null };
  if (evaluated.allocations.length === 0) return { allowed: false, balance: null };
  const remaining = evaluated.allocations.reduce(
    (sum, allocation) => sum + allocation.remaining,
    0n,
  );
  return { allowed: remaining >= required, balance: { remaining } };
}

// @lat: [[allowances#Safety requirements]]
// Decide the full report before staging any deduction. A refusal changes no balance.
export function prepareConsumption(allocations: readonly MeteredAllowance[], amount: bigint) {
  const available = allocations.reduce((sum, allocation) => sum + allocation.remaining, 0n);
  const success = available >= amount;
  let needed = success ? amount : 0n;
  const updates: { readonly entitlementId: string; readonly baseConsumed: bigint }[] = [];
  for (const allocation of allocations) {
    if (needed === 0n) break;
    const quantity = allocation.remaining < needed ? allocation.remaining : needed;
    if (quantity === 0n) continue;
    const entitlement = allocation.entitlement;
    updates.push({
      entitlementId: entitlement.id,
      baseConsumed: entitlement.baseConsumed + quantity,
    });
    needed -= quantity;
  }
  return {
    result: { success, consumed: success ? amount : 0n } satisfies ReportResult,
    updates,
  };
}

export function invalidInput(message: string) {
  return new SynzaError({ code: "INVALID_INPUT", message });
}

export function accountingError() {
  return new SynzaError({
    code: "INTERNAL_ERROR",
    message: "Stored allowance accounting is invalid.",
  });
}

export function mapAllowanceError(error: unknown): SynzaError {
  if (error instanceof SynzaError) return error;
  if (error instanceof CustomerError) return new SynzaError(error);
  // Decode failures describe invalid billing state, not an unavailable store.
  if (Schema.isSchemaError(error)) return accountingError();
  if (error instanceof JazzError || error instanceof JazzWriteRejected) {
    return new SynzaError({
      code:
        error instanceof JazzWriteRejected
          ? error.code === "serialization_conflict" || error.code === "transaction_conflict"
            ? "CONFLICT"
            : "INTERNAL_ERROR"
          : error.operation === "serializableTransaction"
            ? "OUTCOME_UNKNOWN"
            : "SERVICE_UNAVAILABLE",
      message:
        error instanceof JazzWriteRejected
          ? "The billing store rejected the allowance operation."
          : "The billing store did not confirm the allowance operation.",
    });
  }
  return accountingError();
}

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

export function currentAllowances(
  entitlements: readonly Entitlement[],
  assignments: ReadonlyMap<string, Assignment>,
  inclusions: ReadonlyMap<string, Inclusion>,
  asOf: Date,
) {
  const allocations: MeteredAllowance[] = [];
  let booleanAccess = false;
  for (const row of entitlements) {
    const assignment = assignments.get(row.subscriptionId);
    const terms = inclusions.get(row.productFeatureId);
    if (assignment === undefined || terms === undefined) throw accountingError();
    const allowance = allowanceAt(row, assignment, terms, asOf);
    if (allowance?.kind === "boolean") booleanAccess = true;
    else if (allowance !== undefined) allocations.push(allowance);
  }
  // @lat: [[allowances#Consumption ordering]]
  allocations.sort(
    (a, b) =>
      a.resetAt.getTime() - b.resetAt.getTime() ||
      a.allocationAt.getTime() - b.allocationAt.getTime() ||
      (a.entitlement.id < b.entitlement.id ? -1 : a.entitlement.id > b.entitlement.id ? 1 : 0),
  );
  return { allocations, booleanAccess };
}

function validDate(value: Date): Date {
  if (!isValidDate(value)) throw accountingError();
  return value;
}

// @lat: [[subscriptions#Accepted access]]
// New activation needs coverage at activation. Later expiry retains that history.
export function validateActivationCoverage(assignment: Assignment): void {
  const activationAt = assignment.effectiveAt;
  if (activationAt === null) throw accountingError();
  validDate(activationAt);
  const coverageStartsAt = assignment.coverageStartsAt ?? activationAt;
  if (validDate(coverageStartsAt) < activationAt) throw accountingError();
  if (
    assignment.coverageEndsAt !== null &&
    validDate(assignment.coverageEndsAt) <= coverageStartsAt
  )
    throw accountingError();
}

export function eligibleAt(assignment: Assignment, at: Date): boolean {
  validDate(at);
  if (assignment.effectiveAt === null) return false;
  validateActivationCoverage(assignment);
  if (assignment.endedAt !== null) validDate(assignment.endedAt);
  if (assignment.endedAt !== null && assignment.endedAt < assignment.effectiveAt)
    throw accountingError();
  if (
    at < (assignment.coverageStartsAt ?? assignment.effectiveAt) ||
    (assignment.endedAt !== null && at >= assignment.endedAt)
  )
    return false;
  return assignment.coverageEndsAt === null || at < assignment.coverageEndsAt;
}

type MeteredEntitlement = Entitlement & {
  readonly baseConsumed: bigint;
  readonly anchorAt: Date;
  readonly periodOrdinal: bigint;
};

export type AllocationState =
  | { readonly kind: "boolean" }
  | {
      readonly kind: "uninitialized";
      readonly limit: bigint;
      readonly resetInterval: ResetInterval;
    }
  | {
      readonly kind: "metered";
      readonly entitlement: MeteredEntitlement;
      readonly limit: bigint;
      readonly resetInterval: ResetInterval;
      readonly earning: "earned" | "unearned";
    };

// @lat: [[allowances#Allocations and access]]
// Nullable columns remain the storage encoding. Decisions receive only complete states.
export function decodeAllocation(row: Entitlement, terms: Inclusion): AllocationState {
  const empty =
    row.baseConsumed === null &&
    row.anchorAt === null &&
    row.periodOrdinal === null &&
    !row.periodGranted;
  if (terms.limit === null) {
    if (terms.resetInterval !== null || !empty) throw accountingError();
    return { kind: "boolean" };
  }
  nonnegativeCounter(terms.limit);
  if (terms.resetInterval === null) throw accountingError();
  validateInterval(terms.resetInterval);
  if (empty) {
    return { kind: "uninitialized", limit: terms.limit, resetInterval: terms.resetInterval };
  }
  if (row.baseConsumed === null || row.anchorAt === null || row.periodOrdinal === null)
    throw accountingError();
  validDate(row.anchorAt);
  nonnegativeCounter(row.periodOrdinal);
  nonnegativeCounter(row.baseConsumed);
  return {
    kind: "metered",
    entitlement: row as MeteredEntitlement,
    limit: terms.limit,
    resetInterval: terms.resetInterval,
    earning: row.periodGranted ? "earned" : "unearned",
  };
}

function remaining(state: Extract<AllocationState, { kind: "metered" }>): bigint {
  const granted = state.earning === "earned" ? state.limit : 0n;
  return granted > state.entitlement.baseConsumed ? granted - state.entitlement.baseConsumed : 0n;
}

// @lat: [[allowances#Replacement policies]]
// Each new assignment starts its own allowance at accepted activation.
export function reconcileEntitlementAccounting(
  original: Entitlement,
  assignment: Assignment,
  terms: Inclusion,
  options: {
    readonly asOf: Date;
  },
): Entitlement {
  validDate(options.asOf);
  if (
    original.subscriptionId !== assignment.id ||
    original.customerId !== assignment.customerId ||
    original.productFeatureId !== terms.id ||
    terms.planVersionId !== assignment.planVersionId ||
    original.featureId !== terms.featureId
  )
    throw accountingError();
  if (assignment.effectiveAt !== null) validateActivationCoverage(assignment);
  const state = decodeAllocation(original, terms);
  if (state.kind === "boolean") return original;
  const { resetInterval } = state;
  if (assignment.effectiveAt === null || options.asOf < validDate(assignment.effectiveAt))
    return original;
  let row: MeteredEntitlement =
    state.kind === "uninitialized"
      ? { ...original, ...initialMeteredAllowance(assignment.effectiveAt) }
      : state.entitlement;
  const finalOrdinal = nonnegativeCounter(
    periodOrdinalAt(row.anchorAt, resetInterval, options.asOf),
  );
  // @lat: [[subscriptions#Scheduled activation without grace]]
  // An ended source cannot earn at its cutoff, even when maintenance runs later.
  let dueOrdinal = finalOrdinal;
  if (assignment.endedAt !== null) {
    const cutoff = validDate(assignment.endedAt);
    if (cutoff <= row.anchorAt) return original;
    const cutoffOrdinal = periodOrdinalAt(row.anchorAt, resetInterval, cutoff);
    const lastOrdinal =
      boundaryAt(row.anchorAt, resetInterval, cutoffOrdinal).getTime() === cutoff.getTime()
        ? cutoffOrdinal - 1n
        : cutoffOrdinal;
    if (lastOrdinal < dueOrdinal) dueOrdinal = lastOrdinal;
  }
  // @lat: [[allowances#Renewal boundaries]]
  // Every reset replaces the prior balance. Only the final due period remains usable.
  if (dueOrdinal > row.periodOrdinal) {
    const granted = eligibleAt(assignment, boundaryAt(row.anchorAt, resetInterval, dueOrdinal));
    row = {
      ...row,
      baseConsumed: 0n,
      periodOrdinal: dueOrdinal,
      periodGranted: granted,
    };
  }
  // @lat: [[allowances#Renewal boundaries]]
  // Restoration can begin within the current period. Earn it once without
  // changing its identity, anchor, or accepted consumption.
  const earningAt = new Date(
    Math.max(
      boundaryAt(row.anchorAt, resetInterval, row.periodOrdinal).getTime(),
      (assignment.coverageStartsAt ?? assignment.effectiveAt).getTime(),
    ),
  );
  if (!row.periodGranted && earningAt <= options.asOf && eligibleAt(assignment, earningAt)) {
    row = { ...row, periodGranted: true };
  }
  return row;
}

export type MeteredAllowance = {
  readonly kind: "metered";
  readonly entitlement: MeteredEntitlement;
  readonly remaining: bigint;
  readonly resetAt: Date;
  readonly allocationAt: Date;
};

// Only eligible, initialized metered state crosses this seam into consumption.
export function allowanceAt(
  row: Entitlement,
  assignment: Assignment,
  terms: Inclusion,
  at: Date,
): { readonly kind: "boolean" } | MeteredAllowance | undefined {
  if (!eligibleAt(assignment, at)) return undefined;
  const state = decodeAllocation(row, terms);
  if (state.kind === "boolean") return state;
  if (state.kind === "uninitialized") throw accountingError();
  const metered = state.entitlement;
  // @lat: [[storage#Report acceptance]]
  // Current counters cannot satisfy an evaluation instant from an earlier period.
  if (metered.periodOrdinal > periodOrdinalAt(metered.anchorAt, state.resetInterval, at)) {
    throw new SynzaError({
      code: "CONFLICT",
      message: "Allowance period advanced beyond the report decision instant.",
    });
  }
  return {
    kind: "metered",
    entitlement: metered,
    remaining: remaining(state),
    resetAt: boundaryAt(
      metered.anchorAt,
      state.resetInterval,
      nonnegativeCounter(metered.periodOrdinal + 1n),
    ),
    allocationAt: boundaryAt(metered.anchorAt, state.resetInterval, metered.periodOrdinal),
  };
}
