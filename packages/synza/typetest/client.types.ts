import {
  createSynzaClient,
  SynzaError,
  type CustomerPortalInput,
  type SubscribeInput,
  type SubscribeResult,
} from "synza/client";

import type { CustomerPortalResult } from "#customer/customerPortal.command.ts";
import { billingCommands } from "#http/billing.contract.ts";
import type { portalSchema, subscribeSchema } from "#http/billing.handler.ts";

// Every public input key must be serialized; metadata rejects unknown keys at declaration.
export function browserContractFields(
  subscribeFields: Record<
    | (typeof billingCommands.subscribe.required)[number]
    | (typeof billingCommands.subscribe.optional)[number],
    true
  >,
  portalFields: Record<
    [
      ...typeof billingCommands.customerPortal.required,
      ...typeof billingCommands.customerPortal.optional,
    ][number],
    true
  >,
  subscribeWire: Omit<typeof subscribeSchema.Encoded, "customerId">,
  portalWire: Omit<typeof portalSchema.Encoded, "customerId">,
  subscribeInput: SubscribeInput,
  portalInput: CustomerPortalInput,
) {
  const allSubscribeFields: Record<keyof SubscribeInput, true> = subscribeFields;
  const allPortalFields: Record<keyof CustomerPortalInput, true> = portalFields;
  const decodedSubscribe: SubscribeInput = subscribeWire;
  const decodedPortal: CustomerPortalInput = portalWire;
  const encodedSubscribe: Omit<typeof subscribeSchema.Encoded, "customerId"> = subscribeInput;
  const encodedPortal: Omit<typeof portalSchema.Encoded, "customerId"> = portalInput;
  return {
    allSubscribeFields,
    allPortalFields,
    decodedSubscribe,
    decodedPortal,
    encodedSubscribe,
    encodedPortal,
  };
}

export function browserCommandTypes() {
  const client = createSynzaClient({ baseURL: "/billing" });
  const input = { planId: "pro", successUrl: "/success", cancelUrl: "/cancel" };
  const subscribe: Promise<SubscribeResult> = client.subscribe(input);
  const portal: Promise<CustomerPortalResult> = client.customerPortal({ returnUrl: "/billing" });
  void client.subscribe({ ...input, requestKey: "retained-key" });
  // @ts-expect-error Customer identity belongs to the host.
  void client.subscribe({ ...input, customerId: "customer" });
  // @ts-expect-error Customer identity belongs to the host.
  void client.customerPortal({ returnUrl: "/billing", customerId: "customer" });
  // @ts-expect-error Return destinations are required.
  void client.subscribe({ planId: "pro" });
  // @ts-expect-error Only the API root is configurable.
  createSynzaClient({ fetch: globalThis.fetch });
  // @ts-expect-error No browser Customer read surface.
  client.getCustomer({ id: "customer" });
  return { subscribe, portal, error: new SynzaError({ code: "CONFLICT", message: "Conflict" }) };
}
