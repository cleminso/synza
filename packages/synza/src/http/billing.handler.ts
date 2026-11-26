import type { Effect } from "effect";
import type { CustomerProfile } from "../customer/customer.ts";
import type { SynzaError } from "../error/synzaError.ts";
import type { PurchaseInput } from "../subscription/purchase.model.ts";

// @lat: [[billingApi#Customer resolution]]
// Host identify authenticates, resolves the Customer, and authorizes the action.
// Parse input once; trusted calls and webhooks bypass identify.
export type IdentifyContext = { readonly request: Request } & (
  | { readonly action: "subscribe"; readonly input: Omit<PurchaseInput, "customerId"> }
  | { readonly action: "customerPortal"; readonly input: { readonly returnUrl: string } }
);

export type CustomerIdentity = CustomerProfile & { readonly customerId: string };

export type Identify = (
  context: IdentifyContext,
) => CustomerIdentity | null | Promise<CustomerIdentity | null>;

// @lat: [[billingApi#Client commands]]
// HTTP contract only. Preserve the original Request, path, and unread body.
// Customer routes own validation, identify, and errors; Stripe owns ingress.
export type BillingHttpHandler<E = SynzaError, R = never> = (
  request: Request,
) => Effect.Effect<Response, E, R>;
