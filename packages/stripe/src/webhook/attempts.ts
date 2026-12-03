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
        });
        return null;
      }
      yield* tx.update(options.tables.synza_stripe_webhook_event, row.id, {
        status: "processing",
        claimId,
        claimedAt: now,
        attemptCount: row.attemptCount + 1,
        blockedReason: null,
      });
      return { eventRowId: row.id, claimId };
    }),
  ).pipe(Effect.mapError(webhookStorageError));
});

// @lat: [[stripeExecution#Operator reconciliation]]
// Explicit maintenance adds one attempt. It never resets automatic history or
// replaces a processing claim, even when that claim has expired.
export const claimWebhookEventForMaintenance = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: WebhookTables;
  },
  input: {
    readonly eventRowId: string;
    readonly eventId: string;
    readonly accountId: string;
    readonly livemode: boolean;
    readonly expectedAttemptCount: number;
  },
): Effect.fn.Return<{ readonly eventRowId: string; readonly claimId: string } | null, SynzaError> {
  if (
    !input.eventRowId ||
    !input.eventId ||
    !input.accountId ||
    typeof input.livemode !== "boolean" ||
    !Number.isSafeInteger(input.expectedAttemptCount) ||
    input.expectedAttemptCount < 0 ||
    input.expectedAttemptCount >= Number.MAX_SAFE_INTEGER
  )
    return yield* Effect.fail(
      new SynzaError({ code: "INVALID_INPUT", message: "Invalid receipt maintenance identity." }),
    );
  const claimId = crypto.randomUUID();
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const current = yield* readWebhookEvent(tx, options.tables, input.eventRowId);
      const { row } = current;
      if (
        row.eventId !== input.eventId ||
        row.accountId !== input.accountId ||
        row.livemode !== input.livemode
      )
        return yield* Effect.fail(unavailableClaim());
      if (current.status === "processed") return null;
      // Jazz integer columns cannot accept another claim at the signed-32-bit bound.
      if (
        row.status !== "blocked" ||
        row.attemptCount !== input.expectedAttemptCount ||
        row.attemptCount >= 2_147_483_647
      )
        return yield* Effect.fail(unavailableClaim());
      // Checkout completion can send the original source cancellation. Keep it
      // outside read-only maintenance without changing normal processor behavior.
      switch (current.processingInput.kind) {
        case "invoice":
        case "paymentMethod":
        case "invoicePaid":
        case "upgrade":
        case "schedule":
        case "lifecycle":
          break;
        default:
          return yield* Effect.fail(
            new SynzaError({
              code: "CONFLICT",
              message: "This receipt requires purchase continuation, not read-only maintenance.",
            }),
          );
      }
      yield* tx.update(options.tables.synza_stripe_webhook_event, row.id, {
        status: "processing",
        claimId,
        claimedAt: yield* DateTime.nowAsDate,
        attemptCount: row.attemptCount + 1,
        blockedReason: null,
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
      yield* tx.update(options.tables.synza_stripe_webhook_event, row.id, {
        status: "blocked",
        claimId: null,
        claimedAt: null,
        blockedReason: input.failure,
      });
      return { status: "blocked" } as const;
    }),
  ).pipe(Effect.mapError(webhookStorageError));
});
