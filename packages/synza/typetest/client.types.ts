import { createSynzaClient, SynzaError, type SubscribeResult } from "synza/client";
import type { CustomerPortalResult } from "../src/customer/customerPortal.command.ts";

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
