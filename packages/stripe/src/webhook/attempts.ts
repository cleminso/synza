import { DateTime, Effect, Schema } from "effect";
import type { JazzDb } from "jazz-tools/effect";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { readWebhookEvent, webhookStorageError, type WebhookTables } from "./webhook.storage.ts";

// Internal processing bounds, not Stripe SDK retries or delivery retention.
export const webhookClaimLeaseMilliseconds = 60_000;
export const webhookAttemptLimit = 5;
export const webhookRetryDelayMilliseconds = 5_000;

const failureSchema = Schema.Literals([
  "transient_read_failure",
  "evidence_unavailable",
  "outcome_unknown",
  "processing_failed",
]);

const diagnostics = {
  transient_read_failure: "A confirmed transient read failure stopped this attempt.",
  evidence_unavailable: "Required verification evidence is unavailable.",
  outcome_unknown: "The processing outcome requires reconciliation.",
  processing_failed: "Processing stopped without a safe automatic retry.",
  retry_exhausted: "The automatic processing attempt budget is exhausted.",
} as const;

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
        row.status === "pending"
          ? row.nextAttemptAt!.getTime() <= now.getTime()
          : row.status === "processing" &&
            row.claimedAt!.getTime() <= now.getTime() - webhookClaimLeaseMilliseconds;
      if (!eligible) return null;
      if (row.attemptCount >= webhookAttemptLimit) {
        yield* tx.update(options.tables.synza_stripe_webhook_event, row.id, {
          status: "blocked",
          claimId: null,
          claimedAt: null,
          nextAttemptAt: null,
          blockedReason: "retry_exhausted",
          error: diagnostics.retry_exhausted,
          updatedAt: now,
        });
        return null;
      }
      yield* tx.update(options.tables.synza_stripe_webhook_event, row.id, {
        status: "processing",
        claimId,
        claimedAt: now,
        attemptCount: row.attemptCount + 1,
        nextAttemptAt: null,
        blockedReason: null,
        error: null,
        updatedAt: now,
      });
      return { eventRowId: row.id, claimId };
    }),
  ).pipe(Effect.mapError(webhookStorageError));
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// A trusted caller must establish a confirmed transient, read-only failure.
// Current consumer OUTCOME_UNKNOWN errors do not establish that classification.
// Never persist raw errors or use a generic error code as permission to retry.
export const recordWebhookFailure = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: WebhookTables;
  },
  input: {
    readonly eventRowId: string;
    readonly claimId: string;
    readonly failure: typeof failureSchema.Type;
  },
): Effect.fn.Return<{ readonly status: "pending" | "blocked" }, SynzaError> {
  const failure = yield* Schema.decodeEffect(failureSchema)(input.failure).pipe(
    Effect.mapError(
      () =>
        new SynzaError({
          code: "INVALID_INPUT",
          message: "Webhook failure classification is invalid.",
        }),
    ),
  );
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const { row } = yield* readWebhookEvent(tx, options.tables, input.eventRowId);
      if (!input.claimId || row.status !== "processing" || row.claimId !== input.claimId)
        return yield* Effect.fail(unavailableClaim());
      const now = yield* DateTime.nowAsDate;
      const retry = failure === "transient_read_failure" && row.attemptCount < webhookAttemptLimit;
      const reason = failure === "transient_read_failure" && !retry ? "retry_exhausted" : failure;
      const status = retry ? "pending" : "blocked";
      yield* tx.update(options.tables.synza_stripe_webhook_event, row.id, {
        status,
        claimId: null,
        claimedAt: null,
        nextAttemptAt: retry ? new Date(now.getTime() + webhookRetryDelayMilliseconds) : null,
        blockedReason: retry ? null : reason,
        error: diagnostics[reason],
        updatedAt: now,
      });
      return { status } as const;
    }),
  ).pipe(Effect.mapError(webhookStorageError));
});
