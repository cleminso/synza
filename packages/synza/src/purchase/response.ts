/* Describe the browser and server outcomes of a Purchase. */
import type { PaymentAction } from "#setup/provider.ts";

// @lat: [[purchase#Purchase results]]
export type PurchaseResult<Action = PaymentAction> =
  | {
      readonly purchaseId: string;
      readonly status: "accepted" | "pending";
      readonly paymentUrl: null;
    }
  | {
      readonly purchaseId: string;
      readonly status: "interaction_required";
      readonly paymentUrl: string;
      readonly requiredAction?: never;
    }
  | {
      readonly purchaseId: string;
      readonly status: "interaction_required";
      readonly paymentUrl: null;
      readonly requiredAction: Action;
    };
