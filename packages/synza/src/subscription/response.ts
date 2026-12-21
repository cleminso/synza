/* Describe the browser and server outcomes of a Subscription selection. */
import type { PaymentAction } from "#setup/provider.ts";

export const renewalResults = {
  cancel: { status: "scheduled" },
  resume: { status: "accepted" },
} as const;

interface Interaction {
  readonly status: "interaction_required";
  readonly invoice?: {
    readonly invoiceId: string;
    readonly currency: string;
    readonly status: string;
    readonly totalAmount: number;
    readonly hostedUrl: string | null;
  };
}

// @lat: [[subscription#Subscription results]]
export type SubscribeResult<Action = PaymentAction> =
  | { readonly status: "accepted"; readonly paymentUrl: null }
  | { readonly status: "scheduled"; readonly paymentUrl: null }
  | {
      readonly status: "pending";
      readonly paymentUrl: null;
      readonly reason?: "customer_location" | "provider" | "unknown";
    }
  | (Interaction & { readonly paymentUrl: string; readonly requiredAction?: never })
  | (Interaction & { readonly paymentUrl: null; readonly requiredAction: Action });
