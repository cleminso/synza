import type { SynzaIntegration } from "../../../synza/src/setup/createSynza.ts";
import { stripeCustomerProvider } from "../customer/customer.binding.ts";
import { subscribe, type SubscribeOptions } from "../subscription/subscribe.command.ts";

// @lat: [[provider#Dedicated integrations]]
// No resource acquisition or provider calls during binding.
// Guarded clients stay original-request-local.
export function bindStripeIntegration(
  options: Omit<SubscribeOptions, "apiKey" | "tables"> & {
    readonly apiKey: string;
    readonly tables: SubscribeOptions["tables"] &
      Parameters<typeof stripeCustomerProvider>[0]["tables"];
  },
): SynzaIntegration {
  const captured = {
    db: options.db,
    tables: options.tables,
    apiKey: options.apiKey,
    returnUrlBase: options.returnUrlBase,
    approvedReturnOrigins: [...options.approvedReturnOrigins],
    on: options.on ? { ...options.on } : undefined,
    stripeConfig: options.stripeConfig ? { ...options.stripeConfig } : undefined,
  };
  return {
    customerProvider: stripeCustomerProvider(captured),
    subscribe: (input) => subscribe(captured, input),
  };
}
