import { DateTime, Effect, Predicate, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingStorageErrorCode, SynzaError } from "synza/error";

import { WebhookProcessingInputSchema } from "./processing.schema.ts";

export type WebhookEvent = {
  readonly id: string;
  readonly eventId: string;
  readonly type: string;
  readonly paymentMethodId?: string | null | undefined;
  readonly processingInput: unknown;
  readonly status: "pending" | "processing" | "processed" | "blocked";
  readonly claimId: string | null;
  readonly claimedAt: Date | null;
  readonly attemptCount: number;
  readonly nextAttemptAt: Date | null;
  readonly processedAt: Date | null;
  readonly blockedReason: string | null;
  readonly error: string | null;
  readonly receivedAt: Date;
  readonly recordedAt: Date;
  readonly updatedAt: Date;
};

// Match native optional-column and defaulted initializers. Receipt still writes
// validated input; this type does not authorize creating input-free new work.
type WebhookEventInsert = {
  readonly eventId: string;
  readonly type: string;
  readonly paymentMethodId?: string | null | undefined;
  readonly processingInput?: unknown;
  readonly status: WebhookEvent["status"];
  readonly claimId?: string | null;
  readonly claimedAt?: Date | null;
  readonly attemptCount?: number;
  readonly nextAttemptAt?: Date | null;
  readonly processedAt?: Date | null;
  readonly blockedReason?: string | null;
  readonly error?: string | null;
  readonly receivedAt: Date;
  readonly recordedAt: Date;
  readonly updatedAt: Date;
};

export type WebhookTables = {
  readonly synza_stripe_webhook_event: TableProxy<WebhookEvent, WebhookEventInsert> & {
    where(
      filter: { id: string } | { eventId: string } | { paymentMethodId: string; type: string },
    ): QueryBuilder<WebhookEvent>;
  };
};

const validInstant = (value: Date | null) =>
  value instanceof Date && Number.isFinite(value.getTime());

// @lat: [[stripeSchema#Stripe tables#Webhook event]]
// Column nullability cannot establish a valid processing state.
export function hasValidWebhookState(row: WebhookEvent) {
  if (
    !Number.isSafeInteger(row.attemptCount) ||
    row.attemptCount < 0 ||
    ![row.receivedAt, row.recordedAt, row.updatedAt].every(validInstant)
  )
    return false;
  const noClaim = row.claimId === null && row.claimedAt === null;
  if (row.status === "processed")
    return (
      row.attemptCount > 0 &&
      noClaim &&
      row.nextAttemptAt === null &&
      row.blockedReason === null &&
      validInstant(row.processedAt) &&
      row.error === null
    );
  if (row.processedAt !== null) return false;
  if (row.status === "pending")
    return noClaim && validInstant(row.nextAttemptAt) && row.blockedReason === null;
  if (row.status === "blocked")
    return (
      noClaim &&
      row.nextAttemptAt === null &&
      typeof row.blockedReason === "string" &&
      row.blockedReason.length > 0
    );
  return (
    row.status === "processing" &&
    row.attemptCount > 0 &&
    typeof row.claimId === "string" &&
    row.claimId.length > 0 &&
    validInstant(row.claimedAt) &&
    row.nextAttemptAt === null &&
    row.blockedReason === null &&
    row.error === null
  );
}

export const decodeWebhookEventInput = Effect.fnUntraced(function* (row: WebhookEvent) {
  const processingInput = yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema, {
    onExcessProperty: "error",
  })(row.processingInput).pipe(
    Effect.mapError(
      () =>
        new SynzaError({
          code: "OUTCOME_UNKNOWN",
          message: "Stored webhook input is unavailable or incompatible.",
        }),
    ),
  );
  if (
    row.eventId !== processingInput.webhookIdentities.eventId ||
    row.type !== processingInput.webhookIdentities.type ||
    (row.paymentMethodId ?? null) !==
      (processingInput.kind === "paymentMethod" ? processingInput.paymentMethodId : null)
  )
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Stored webhook identities differ." }),
    );
  return processingInput;
});

const unavailableClaim = () =>
  new SynzaError({
    code: "CONFLICT",
    message: "Webhook processing ownership is unavailable.",
  });

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Claims, failures, and consumers share stored-state and canonical-identity checks.
export const readWebhookEvent = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: WebhookTables,
  eventRowId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_webhook_event.where({ id: eventRowId }));
  const row = rows[0];
  if (
    !eventRowId ||
    rows.length !== 1 ||
    !row ||
    row.id !== eventRowId ||
    !hasValidWebhookState(row)
  )
    return yield* Effect.fail(unavailableClaim());
  const processingInput = yield* decodeWebhookEventInput(row);
  const matching = yield* tx.all(tables.synza_stripe_webhook_event.where({ eventId: row.eventId }));
  if (matching.length !== 1 || matching[0]?.id !== row.id)
    return yield* Effect.fail(unavailableClaim());
  return { row, processingInput };
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Expiry permits reclaim; only an accepted replacement revokes the previous token.
export const readWebhookClaim = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: WebhookTables,
  input: { readonly eventRowId: string; readonly claimId: string },
) {
  if (!input.claimId) return yield* Effect.fail(unavailableClaim());
  const { row, processingInput } = yield* readWebhookEvent(tx, tables, input.eventRowId);
  if (row.status === "processed") return { status: "processed" as const, processingInput };
  if (row.status !== "processing" || row.claimId !== input.claimId)
    return yield* Effect.fail(unavailableClaim());
  return { status: "processing" as const, processingInput };
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// The caller verifies ownership and input, then accepts billing effects and this
// completion in the same transaction. Keep authority-error mapping at that boundary.
export const markWebhookProcessed = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: WebhookTables,
  eventRowId: string,
) {
  const now = yield* DateTime.nowAsDate;
  yield* tx.update(tables.synza_stripe_webhook_event, eventRowId, {
    status: "processed",
    processedAt: now,
    claimId: null,
    claimedAt: null,
    nextAttemptAt: null,
    blockedReason: null,
    error: null,
    updatedAt: now,
  });
});

export function webhookStorageError(error: unknown): SynzaError {
  if (error instanceof SynzaError) return error;
  if (typeof error === "object" && Predicate.hasProperty(error, "_tag"))
    return new SynzaError({
      code: billingStorageErrorCode(error),
      message: "The billing store did not confirm webhook work.",
    });
  return new SynzaError({ code: "INTERNAL_ERROR", message: "Webhook processing failed." });
}
