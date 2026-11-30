import { Effect } from "effect";

import { SynzaError } from "./synzaError.ts";

// @lat: [[billingApi#Execution surfaces]]
// Native execution preserves typed errors. Keep unexpected defects safe for callers.
export async function executePromise<A>(
  operation: Effect.Effect<A, SynzaError>,
  failureMessage = "The billing operation failed.",
): Promise<A> {
  return Effect.runPromise(operation).catch((error: unknown) => {
    throw error instanceof SynzaError
      ? error
      : new SynzaError({ code: "INTERNAL_ERROR", message: failureMessage });
  });
}
