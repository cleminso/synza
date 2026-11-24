import { Effect, Predicate, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import { billingStorageErrorCode, SynzaError } from "synza/effect";
import { WebhookProcessingInputSchema } from "./webhook.ts";

export type WebhookEvent = {
  readonly id: string;
  readonly eventId: string;
  readonly type: string;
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
    where(filter: { id: string } | { eventId: string }): QueryBuilder<WebhookEvent>;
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
    return row.attemptCount > 0 && noClaim && row.nextAttemptAt === null && row.blockedReason === null &&
      validInstant(row.processedAt) && row.error === null;
  if (row.processedAt !== null) return false;
  if (row.status === "pending")
    return noClaim && validInstant(row.nextAttemptAt) && row.blockedReason === null;
  if (row.status === "blocked")
    return noClaim && row.nextAttemptAt === null &&
      typeof row.blockedReason === "string" && row.blockedReason.length > 0;
  return row.status === "processing" && row.attemptCount > 0 &&
    typeof row.claimId === "string" && row.claimId.length > 0 &&
    validInstant(row.claimedAt) && row.nextAttemptAt === null &&
    row.blockedReason === null && row.error === null;
}

export const decodeWebhookEventInput = Effect.fnUntraced(function* (row: WebhookEvent) {
  const processingInput = yield* Schema.decodeUnknownEffect(
    WebhookProcessingInputSchema,
    { onExcessProperty: "error" },
  )(row.processingInput).pipe(
    Effect.mapError(() =>
      new SynzaError({
        code: "OUTCOME_UNKNOWN",
        message: "Stored webhook input is unavailable or incompatible.",
      }),
    ),
  );
  if (
    row.eventId !== processingInput.webhookIdentities.eventId ||
    row.type !== processingInput.webhookIdentities.type
  )
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Stored webhook identities differ." }),
    );
  return processingInput;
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
