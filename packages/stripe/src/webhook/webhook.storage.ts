import { DateTime, Effect, Predicate, Schema } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingStorageErrorCode, SynzaError } from "synza/error";

import {
  WebhookProcessingInputSchema,
  webhookWorkSchemas,
  WebhookIdentityFields,
  type WebhookProcessingInput,
} from "./processing.schema.ts";

export const webhookWorkColumns = [
  "stripeCustomerId",
  "subscriptionId",
  "operationId",
  "planVersionId",
  "checkoutSessionId",
  "invoiceId",
  "paymentMethodId",
  "requestKey",
  "metadataRequestId",
  "observePaymentDefault",
  "scheduleId",
  "releasedSubscriptionId",
  "scheduleStatus",
  "scheduleEndBehavior",
  "scheduleCanceledAt",
  "scheduleReleasedAt",
  "scheduleCompletedAt",
  "invoiceLines",
  "upgradeLines",
  "schedulePhases",
] as const;
type NativeWork = {
  readonly stripeCustomerId: string | null;
  readonly subscriptionId: string | null;
  readonly operationId: string | null;
  readonly planVersionId: string | null;
  readonly checkoutSessionId: string | null;
  readonly invoiceId: string | null;
  readonly paymentMethodId: string | null;
  readonly requestKey: string | null;
  readonly metadataRequestId: string | null;
  readonly observePaymentDefault: boolean | null;
  readonly scheduleId: string | null;
  readonly releasedSubscriptionId: string | null;
  readonly scheduleStatus: string | null;
  readonly scheduleEndBehavior: string | null;
  readonly scheduleCanceledAt: number | null;
  readonly scheduleReleasedAt: number | null;
  readonly scheduleCompletedAt: number | null;
  readonly invoiceLines: unknown;
  readonly upgradeLines: unknown;
  readonly schedulePhases: unknown;
};

export type WebhookEvent = NativeWork & {
  readonly id: string;
  readonly eventId: string;
  readonly type: string;
  readonly accountId: string;
  readonly livemode: boolean;
  readonly apiVersion: string;
  readonly kind: WebhookProcessingInput["kind"];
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
type WebhookEventInsert = Partial<NativeWork> & {
  readonly eventId: string;
  readonly type: string;
  readonly accountId: string;
  readonly livemode: boolean;
  readonly apiVersion: string;
  readonly kind: WebhookProcessingInput["kind"];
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
      filter:
        | { id: string }
        | { eventId: string }
        | { paymentMethodId: string; type: string }
        | { invoiceId: string; type: string },
    ): QueryBuilder<WebhookEvent>;
  };
};

const validInstant = (value: Date | null) =>
  value instanceof Date && Number.isFinite(value.getTime());
const validType = (schema: Schema.Top, type: string) => Schema.is(schema)(type);

// @lat: [[stripeSchema#Stripe tables#Webhook event]]
// Column nullability cannot establish a valid processing state.
export function hasValidWebhookState(row: WebhookEvent) {
  if (
    !Schema.is(Schema.Struct(WebhookIdentityFields))(row) ||
    !Object.hasOwn(webhookWorkSchemas, row.kind) ||
    !validType(webhookWorkSchemas[row.kind].fields.type, row.type) ||
    !Number.isSafeInteger(row.attemptCount) ||
    row.attemptCount < 0 ||
    ![row.receivedAt, row.recordedAt, row.updatedAt].every(validInstant)
  )
    return false;
  const noClaim = row.claimId === null && row.claimedAt === null;
  if (row.status === "processed")
    return (
      (row.type !== "invoice.deleted" ||
        (row.kind === "invoice" &&
          typeof row.invoiceId === "string" &&
          row.invoiceId.length > 0)) &&
      (row.type !== "payment_method.detached" ||
        (row.kind === "paymentMethod" &&
          typeof row.paymentMethodId === "string" &&
          row.paymentMethodId.length > 0)) &&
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
  const fields = webhookWorkSchemas[row.kind]?.fields;
  if (!fields || webhookWorkColumns.some((key) => !(key in fields) && row[key] != null))
    return yield* Effect.fail(
      new SynzaError({ code: "OUTCOME_UNKNOWN", message: "Stored webhook work is invalid." }),
    );
  // Select native kind fields so strict decoding also rejects nested JSON excess.
  // Scheduling and unrelated null columns are not processing input.
  const facts = Object.fromEntries(
    Object.keys(fields).map((key) => [key, row[key as keyof WebhookEvent]]),
  );
  const processingInput = yield* Schema.decodeUnknownEffect(WebhookProcessingInputSchema, {
    onExcessProperty: "error",
  })(facts).pipe(
    Effect.mapError(
      () =>
        new SynzaError({
          code: "OUTCOME_UNKNOWN",
          message: "Stored webhook input is unavailable or incompatible.",
        }),
    ),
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
  const matching = yield* tx.all(tables.synza_stripe_webhook_event.where({ eventId: row.eventId }));
  if (matching.length !== 1 || matching[0]?.id !== row.id)
    return yield* Effect.fail(unavailableClaim());
  if (row.status === "processed") return { row, status: "processed" as const };
  const processingInput = yield* decodeWebhookEventInput(row);
  return { row, status: "unfinished" as const, processingInput };
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Expiry permits reclaim; only an accepted replacement revokes the previous token.
export const readWebhookClaim = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: WebhookTables,
  input: { readonly eventRowId: string; readonly claimId: string },
) {
  if (!input.claimId) return yield* Effect.fail(unavailableClaim());
  const current = yield* readWebhookEvent(tx, tables, input.eventRowId);
  const { row } = current;
  if (current.status === "processed") return { status: "processed" as const };
  if (row.status !== "processing" || row.claimId !== input.claimId)
    return yield* Effect.fail(unavailableClaim());
  return { status: "processing" as const, processingInput: current.processingInput };
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// The caller verifies ownership and input, then accepts billing effects and this
// completion in the same transaction. Keep authority-error mapping at that boundary.
export const markWebhookProcessed = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: WebhookTables,
  eventRowId: string,
) {
  const rows = yield* tx.all(tables.synza_stripe_webhook_event.where({ id: eventRowId }));
  const row = rows[0];
  if (rows.length !== 1 || !row) return yield* Effect.fail(unavailableClaim());
  const clearedWork = Object.fromEntries(webhookWorkColumns.map((key) => [key, null]));
  const now = yield* DateTime.nowAsDate;
  yield* tx.update(tables.synza_stripe_webhook_event, eventRowId, {
    ...clearedWork,
    paymentMethodId: row.type === "payment_method.detached" ? row.paymentMethodId : null,
    invoiceId: row.type === "invoice.deleted" ? row.invoiceId : null,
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
