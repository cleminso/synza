import { Cause, Effect, Exit } from "effect";

import { observePublicCause, publicError } from "#errors/public.ts";
import { SynzaError } from "#errors/synzaError.ts";

// @lat: [[billingApi#Execution surfaces]]
// Native execution preserves typed errors. Keep unexpected defects safe for callers.
export async function executePromise<A>(
  operation: Effect.Effect<A, SynzaError>,
  failureMessage = "The billing operation failed.",
): Promise<A> {
  const exit = await Effect.runPromiseExit(operation.pipe(Effect.tapCause(observePublicCause)));
  if (Exit.isSuccess(exit)) return exit.value;
  // Observe all reasons before selecting the historical Promise rejection.
  // A cleanup defect must not replace the original typed failure identity.
  const typed = exit.cause.reasons.find(
    (reason): reason is Cause.Fail<SynzaError> =>
      reason._tag === "Fail" && reason.error instanceof SynzaError,
  );
  throw publicError(typed?.error, failureMessage);
}
