/* Describe purchase failures and preserve the information needed to retry. */
import { Data } from "effect";
import type { Redacted } from "effect";
import type { JazzError } from "jazz-tools/effect";

type MissingResource =
  | { readonly _tag: "Customer"; readonly customerId: string }
  | { readonly _tag: "Plan"; readonly planId: string }
  | { readonly _tag: "Purchase"; readonly customerId: string; readonly purchaseId: string };
export class PurchaseResourceNotFound extends Data.TaggedError("PurchaseResourceNotFound")<{
  reason: MissingResource;
}> {}

export class ChangedCustomer extends Data.TaggedError("ChangedCustomer")<{ customerId: string }> {}
export class PurchaseConflict extends Data.TaggedError("PurchaseConflict")<{
  purchaseId: string;
}> {}
export class PaymentRequired extends Data.TaggedError("PaymentRequired")<{ purchaseId?: string }> {}

export class PreparationUnknown extends Data.TaggedError("PurchaseOutcomeUnknown")<{
  customerId: string;
  planId: string;
  purchaseId: string | undefined;
  cause: Redacted.Redacted<JazzError>;
}> {
  readonly stage = "preparation";
}
export class AcceptanceUnknown extends Data.TaggedError("PurchaseOutcomeUnknown")<{
  customerId: string;
  purchaseId: string;
  cause: Redacted.Redacted<JazzError>;
}> {
  readonly stage = "acceptance";
}

// @lat: [[purchase#Handle uncertain payment]]
export class PurchaseContinuationFailed<E> extends Data.TaggedError("PurchaseContinuationFailed")<{
  purchaseId: string;
  cause: Redacted.Redacted<E>;
}> {}
