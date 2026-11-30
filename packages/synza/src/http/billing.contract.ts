import type { PurchaseInput } from "#subscription/purchase.model.ts";

export type SubscribeInput = Omit<PurchaseInput, "customerId">;
export type CustomerPortalInput = { readonly returnUrl: string };

// @lat: [[billingApi#Client commands]]
// Transport facts only: this module must remain safe for native browser clients.
export const billingDefaultBasePath = "/synza";
export const billingHttpMethod = "POST";
export const billingCommands = {
  subscribe: {
    path: "/api/subscribe",
    required: [
      "planId",
      "successUrl",
      "cancelUrl",
    ] as const satisfies readonly (keyof SubscribeInput)[],
    optional: ["requestKey"] as const satisfies readonly (keyof SubscribeInput)[],
  },
  customerPortal: {
    path: "/api/customer-portal",
    required: ["returnUrl"] as const satisfies readonly (keyof CustomerPortalInput)[],
    optional: [] as const satisfies readonly (keyof CustomerPortalInput)[],
  },
} as const;
