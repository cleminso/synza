import type { Effect } from "effect";

import type { createSynza, CustomerPortalInput, CustomerPortalResult } from "synza";
import type {
  createSynza as createEffectSynza,
  CustomerPortalResult as EffectPortalResult,
  SynzaError,
} from "synza/effect";

// @lat: [[billingApi#Execution surfaces]]
export function acceptsConfiguredPortal(
  promise: Awaited<ReturnType<typeof createSynza>>,
  effects: Effect.Success<ReturnType<typeof createEffectSynza>>,
) {
  const input: CustomerPortalInput = { customerId: "customer", returnUrl: "/billing" };
  const result: Promise<CustomerPortalResult> = promise.customerPortal(input);
  const effect: Effect.Effect<EffectPortalResult, SynzaError> = effects.customerPortal(input);
  return { result, effect };
}

export function rejectsInvalidPortalInputs(billing: Awaited<ReturnType<typeof createSynza>>) {
  return {
    // @ts-expect-error Trusted portal calls require an explicit public Customer ID.
    noCustomer: billing.customerPortal({ returnUrl: "/billing" }),
    // @ts-expect-error Portal calls require an explicit return destination.
    noDestination: billing.customerPortal({ customerId: "customer" }),
    configuration: billing.customerPortal({
      customerId: "customer",
      returnUrl: "/",
      // @ts-expect-error Portal calls do not expose portal configuration controls.
      configuration: "bpc",
    }),
  };
}
