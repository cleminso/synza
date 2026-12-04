import { Deferred, Effect, Exit } from "effect";
import { JazzError } from "jazz-tools/effect";

import { SynzaError } from "synza/error";

import {
  claimWebhookEvent,
  discoverWebhookWork,
  webhookStorageError,
  webhookPublicError,
} from "./inbox.ts";
import { processWebhookClaim, type ProcessorOptions } from "./process.ts";

export type { StripeProcessorTables } from "./process.ts";

export type StripeProcessor<E = SynzaError> = {
  readonly run: Effect.Effect<void, E>;
  readonly ready: Effect.Effect<void, E>;
  readonly isAvailable?: (() => boolean) | undefined;
  readonly stop: () => void;
};

// @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
// Core owns this fiber's scope and drains it before releasing owned storage.
export const makeStripeProcessor = Effect.fnUntraced(function* (
  options: ProcessorOptions,
): Effect.fn.Return<StripeProcessor> {
  const ready = yield* Deferred.make<void, SynzaError>();
  const stopped = yield* Deferred.make<void>();
  let stopping = false;
  let started = false;
  let available = false;
  const run = Effect.gen(function* () {
    if (started)
      return yield* Effect.fail(
        new SynzaError({
          code: "CONFLICT",
          message: "Stripe processing has already started.",
        }),
      );
    started = true;
    // Duplicate invocation does not own the original invocation's finalizer.
    return yield* Effect.gen(function* () {
      let first = true;
      let failedScans = 0;
      while (!stopping) {
        const scan = yield* discoverWebhookWork(options).pipe(Effect.exit);
        if (Exit.isFailure(scan)) {
          available = false;
          // @lat: [[stripeExecution#Processing and recovery decisions]]
          // Only native read failures permit a new scan. Claims and work never
          // enter this retry loop; partial query results are discarded.
          failedScans++;
          const reason = scan.cause.reasons[0];
          if (
            scan.cause.reasons.length !== 1 ||
            reason?._tag !== "Fail" ||
            !(reason.error instanceof JazzError) ||
            reason.error.operation !== "all" ||
            (first && failedScans >= 5)
          )
            return yield* scan.pipe(Effect.mapError(webhookStorageError));
          if (failedScans === 5)
            yield* Effect.logError(
              "Billing discovery remains unavailable; read-only recovery continues.",
            );
          yield* Effect.raceFirst(
            Effect.sleep(1_000 * 2 ** Math.min(failedScans - 1, 3)),
            Deferred.await(stopped),
          );
          continue;
        }
        if (stopping) return;
        failedScans = 0;
        available = true;
        if (first) {
          first = false;
          yield* Deferred.succeed(ready, undefined);
        }
        for (const candidate of scan.value) {
          if (stopping) return;
          const claim = yield* claimWebhookEvent(options, { eventRowId: candidate.id });
          if (claim) yield* processWebhookClaim(options, claim);
        }
        if (scan.value.length === 0)
          yield* Effect.raceFirst(Effect.sleep("1 second"), Deferred.await(stopped));
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          available = false;
        }),
      ),
    );
  }).pipe(Effect.mapError(webhookPublicError));
  return {
    run,
    ready: Deferred.await(ready),
    isAvailable: () => available,
    stop: () => {
      stopping = true;
      available = false;
      Deferred.doneUnsafe(stopped, Effect.void);
    },
  };
});
