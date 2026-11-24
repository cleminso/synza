import type { Effect, Scope } from "effect";
import type { SynzaError } from "synza/effect";

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Contract only. Stripe owns indexed discovery, fenced claims/reclaims, finite
// retries, durable failures, and consumers. Start awaits active discovery and
// processing without incoming requests. Failed/blocked events are not loop failures.
export type StripeProcessor<E = SynzaError> = {
  readonly start: Effect.Effect<void, E, Scope.Scope>;
  // Setup closes admission on fatal failure. Cleanup preserves unfinished work
  // and never closes supplied Jazz.
  readonly failure: Effect.Effect<never, E>;
};
