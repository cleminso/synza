import { Predicate, Schema } from "effect";
import { CustomerError, CustomerIdSchema } from "../customers/customer.ts";
import { SynzaError } from "../error/synzaError.ts";
import { billingStorageErrorCode } from "../error/billingError.ts";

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
export function initialMeteredAllowance(limit: bigint, activationAt: Date, periodId: string) {
  return { limit, baseConsumed: 0n, anchorAt: activationAt, periodId, periodOrdinal: 0n };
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
  if (typeof error === "object" && Predicate.hasProperty(error, "_tag")) {
    return new SynzaError({
      code: billingStorageErrorCode(error),
      message:
        error._tag === "JazzWriteRejected"
          ? "The billing store rejected the allowance operation."
          : "The billing store did not confirm the allowance operation.",
    });
  }
  return accountingError();
}
