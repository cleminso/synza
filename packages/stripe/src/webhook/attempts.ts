import { DateTime, Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { readWebhookEvent, webhookStorageError, type WebhookTables } from "./webhook.storage.ts";

// Internal processing bounds, not Stripe SDK retries or delivery retention.
export const webhookClaimLeaseMilliseconds = 60_000;
export const webhookAttemptLimit = 5;

const unavailableClaim = () =>
  new SynzaError({ code: "CONFLICT", message: "Webhook processing ownership is unavailable." });

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Expiry permits replacement, not another remote mutation. This internal claim
// supports the read-only verification consumer; it does not dispatch any work.
export const claimWebhookEvent = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: WebhookTables;
  },
  input: { readonly eventRowId: string },
): Effect.fn.Return<{ readonly eventRowId: string; readonly claimId: string } | null, SynzaError> {
  // Keep the candidate identity across confirmed-conflict retries. An uncertain
  // acceptance is propagated, not retried or compensated with another claim.
  const claimId = crypto.randomUUID();
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const { row } = yield* readWebhookEvent(tx, options.tables, input.eventRowId);
      const now = yield* DateTime.nowAsDate;
      const eligible =
        row.status === "pending" ||
        (row.status === "processing" &&
          row.claimedAt!.getTime() <= now.getTime() - webhookClaimLeaseMilliseconds);
      if (!eligible) return null;
      if (row.attemptCount >= webhookAttemptLimit) {
        yield* tx.update(options.tables.synza_stripe_webhook_event, row.id, {
          status: "blocked",
          claimId: null,
          claimedAt: null,
          blockedReason: "retry_exhausted",
          updatedAt: now,
        });
        return null;
      }
      yield* tx.update(options.tables.synza_stripe_webhook_event, row.id, {
        status: "processing",
        claimId,
        claimedAt: now,
        attemptCount: row.attemptCount + 1,
        blockedReason: null,
        updatedAt: now,
      });
      return { eventRowId: row.id, claimId };
    }),
  ).pipe(Effect.mapError(webhookStorageError));
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Failed verification blocks this receipt. Lease recovery is separate and does
// not authorize resending provider mutations.
export const recordWebhookFailure = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: WebhookTables;
  },
  input: {
    readonly eventRowId: string;
    readonly claimId: string;
    readonly failure: "evidence_unavailable" | "processing_failed";
  },
): Effect.fn.Return<{ readonly status: "blocked" }, SynzaError> {
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const { row } = yield* readWebhookEvent(tx, options.tables, input.eventRowId);
      if (!input.claimId || row.status !== "processing" || row.claimId !== input.claimId)
        return yield* Effect.fail(unavailableClaim());
      const now = yield* DateTime.nowAsDate;
      yield* tx.update(options.tables.synza_stripe_webhook_event, row.id, {
        status: "blocked",
        claimId: null,
        claimedAt: null,
        blockedReason: input.failure,
        updatedAt: now,
      });
      return { status: "blocked" } as const;
    }),
  ).pipe(Effect.mapError(webhookStorageError));
});
