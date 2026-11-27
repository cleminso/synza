import type { SynzaIntegration } from "../../../synza/src/setup/createSynza.ts";
import { stripeCustomerProvider } from "../customer/customer.binding.ts";
import { makePurchaseIntegration } from "../subscription/purchase.binding.ts";

// @lat: [[provider#Dedicated integrations]]
// No resource acquisition or provider calls during binding.
// Guarded clients stay original-request-local.
export function bindStripeIntegration(
  options: Parameters<typeof makePurchaseIntegration>[0] & {
    readonly apiKey: string;
    readonly tables: Parameters<typeof makePurchaseIntegration>[0]["tables"] &
      Parameters<typeof stripeCustomerProvider>[0]["tables"];
  },
): SynzaIntegration {
  const captured = {
    db: options.db,
    tables: options.tables,
    apiKey: options.apiKey,
    stripeConfig: options.stripeConfig ? { ...options.stripeConfig } : undefined,
  };
  return {
    customerProvider: stripeCustomerProvider(captured),
    purchaseIntegration: makePurchaseIntegration(captured),
  };
}
