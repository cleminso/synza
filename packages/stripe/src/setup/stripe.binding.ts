import type { SynzaIntegration } from "#synza/setup/createSynza.ts";
import { stripeCustomerProvider } from "../customers/customerProvider.ts";
import { subscribe } from "../subscriptions/subscribe.command.ts";

// @lat: [[provider#Dedicated integrations]]
// No resource acquisition or provider calls during binding.
// Guarded clients stay original-request-local.
export function bindStripeIntegration(
  options: Omit<Parameters<typeof subscribe>[0], "apiKey" | "tables"> & {
    readonly apiKey: string;
    readonly tables: Parameters<typeof subscribe>[0]["tables"] &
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
