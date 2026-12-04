import { Effect } from "effect";

import type { CustomerProvider } from "../../src/customers/integration.ts";
import { billingStorage } from "../support/billing.ts";

export const customerStore = billingStorage;

export const localProvider: CustomerProvider = {
  occupiedPlanVersions: () => Effect.succeed([]),
  synchronize: () => Effect.void,
  prepareRemoval: () => Effect.succeed(() => Effect.void),
};
