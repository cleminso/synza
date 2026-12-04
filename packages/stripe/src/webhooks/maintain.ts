import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import {
  claimWebhookEventForMaintenance,
  readWebhookEvent,
  webhookStorageError,
  webhookPublicError,
} from "./inbox.ts";
import { processWebhookClaim, type StripeProcessorTables } from "./process.ts";

// @lat: [[stripeExecution#Operator reconciliation]]
// Trusted maintenance uses the same read-only verification and acceptance path
// as the processor. No new purchase or provider mutation is admitted here.
export const reconcileWebhookEvent = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: StripeProcessorTables;
    readonly apiKey: string;
    readonly stripeConfig?: Stripe.StripeConfig | undefined;
  },
  input: Parameters<typeof claimWebhookEventForMaintenance>[1],
): Effect.fn.Return<
  { readonly status: "processed" } | { readonly status: "blocked"; readonly reason: string },
  SynzaError
> {
  const claim = yield* claimWebhookEventForMaintenance(options, input);
  if (!claim) return { status: "processed" };
  // Maintenance does not dispatch arbitrary host work through lifecycle callbacks.
  yield* processWebhookClaim({ ...options, on: undefined }, claim).pipe(
    Effect.mapError(webhookPublicError),
  );
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const { row } = yield* readWebhookEvent(tx, options.tables, input.eventRowId);
      if (
        row.eventId !== input.eventId ||
        row.accountId !== input.accountId ||
        row.livemode !== input.livemode
      )
        return yield* Effect.fail(
          new SynzaError({ code: "CONFLICT", message: "Receipt maintenance identity changed." }),
        );
      if (row.status === "processed") return { status: "processed" } as const;
      if (row.status === "blocked" && row.attemptCount === input.expectedAttemptCount + 1)
        return { status: "blocked", reason: row.blockedReason! } as const;
      return yield* Effect.fail(
        new SynzaError({
          code: "OUTCOME_UNKNOWN",
          message: "Receipt maintenance completion is unconfirmed.",
        }),
      );
    }),
  ).pipe(Effect.mapError(webhookStorageError));
});
