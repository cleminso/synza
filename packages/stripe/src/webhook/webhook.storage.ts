import { Effect, Predicate, Schema, Struct } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import type { JazzTransaction } from "jazz-tools/effect";

import { billingStorageErrorCode, SynzaError } from "synza/error";

import {
  WebhookProcessingInputSchema,
  WebhookIdentityFields,
  type WebhookProcessingInput,
} from "./processing.schema.ts";

type WebhookWorkColumns = {
  readonly invoiceId: string | null;
  readonly paymentMethodId: string | null;
  readonly workKind: WebhookProcessingInput["kind"] | null;
  readonly stripeCustomerId: string | null;
  readonly subscriptionId: string | null;
  readonly operationId: string | null;
  readonly planVersionId: string | null;
  readonly metadataRequestId: string | null;
  readonly requestKey: string | null;
  readonly scheduleId: string | null;
  readonly releasedSubscriptionId: string | null;
  readonly checkoutSessionId: string | null;
};

const clearedWork = {
  workKind: null,
  stripeCustomerId: null,
  subscriptionId: null,
  operationId: null,
  planVersionId: null,
  metadataRequestId: null,
  requestKey: null,
  scheduleId: null,
  releasedSubscriptionId: null,
  checkoutSessionId: null,
} as const;

export type WebhookEvent = WebhookWorkColumns & {
  readonly id: string;
  readonly eventId: string;
  readonly type: string;
  readonly accountId: string;
  readonly livemode: boolean;
  readonly apiVersion: string;
  readonly status: "pending" | "processing" | "processed" | "blocked";
  readonly claimId: string | null;
  readonly claimedAt: Date | null;
  readonly attemptCount: number;
  readonly blockedReason: string | null;
  readonly receivedAt: Date;
};

type WebhookEventInsert = Partial<WebhookWorkColumns> & {
  readonly eventId: string;
  readonly type: string;
  readonly accountId: string;
  readonly livemode: boolean;
  readonly apiVersion: string;
  readonly status: WebhookEvent["status"];
  readonly claimId?: string | null;
  readonly claimedAt?: Date | null;
  readonly attemptCount?: number;
  readonly blockedReason?: string | null;
  readonly receivedAt: Date;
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
const processingSchema = Schema.Struct(WebhookIdentityFields);
const validResourceKey = (value: string | null) =>
  value === null || Schema.is(Schema.NonEmptyString)(value);

function processingFacts(row: WebhookEvent) {
  const fields = WebhookProcessingInputSchema.members.find((schema) =>
    Schema.is(schema.fields.kind)(row.workKind),
  )?.fields;
  if (!fields) return undefined;
  const facts: Record<string, unknown> = {
    ...Struct.pick(row, ["eventId", "type", "apiVersion", "accountId", "livemode"]),
    kind: row.workKind,
  };
  // Null means unused or explicitly absent. Keep it for applicable fields,
  // and reject non-null facts which belong to a different work kind.
  const work = Struct.pick(row, [
    "stripeCustomerId",
    "subscriptionId",
    "operationId",
    "planVersionId",
    "metadataRequestId",
    "requestKey",
    "scheduleId",
    "releasedSubscriptionId",
    "checkoutSessionId",
    "invoiceId",
    "paymentMethodId",
  ]);
  for (const [key, value] of Object.entries(work)) {
    if (Object.hasOwn(fields, key)) facts[key] = value;
    else if (value !== null) return undefined;
  }
  return facts;
}

// @lat: [[stripeSchema#Stripe tables#Webhook event]]
// Column nullability cannot establish a valid processing state.
export function hasValidWebhookState(row: WebhookEvent) {
  if (
    !Schema.is(processingSchema)(row) ||
    !WebhookProcessingInputSchema.members.some((schema) =>
      Schema.is(schema.fields.type)(row.type),
    ) ||
    !Number.isSafeInteger(row.attemptCount) ||
    row.attemptCount < 0 ||
    !validInstant(row.receivedAt) ||
    !validResourceKey(row.invoiceId) ||
    !validResourceKey(row.paymentMethodId)
  )
    return false;
  const noClaim = row.claimId === null && row.claimedAt === null;
  if (row.status === "processed")
    return (
      (row.type === "invoice.deleted" ? row.invoiceId !== null : row.invoiceId === null) &&
      (row.type === "payment_method.detached"
        ? row.paymentMethodId !== null
        : row.paymentMethodId === null) &&
      row.attemptCount > 0 &&
      noClaim &&
      row.blockedReason === null &&
      Object.entries(clearedWork).every(([key]) => row[key as keyof typeof clearedWork] === null)
    );
  if (row.status === "pending") return noClaim && row.blockedReason === null;
  if (row.status === "blocked")
    return noClaim && typeof row.blockedReason === "string" && row.blockedReason.length > 0;
  return (
    row.status === "processing" &&
    row.attemptCount > 0 &&
    typeof row.claimId === "string" &&
    row.claimId.length > 0 &&
    validInstant(row.claimedAt) &&
    row.blockedReason === null
  );
}

export const decodeWebhookEventInput = Effect.fnUntraced(function* (row: WebhookEvent) {
  const facts = processingFacts(row);
  if (!facts)
    return yield* Effect.fail(
      new SynzaError({ code: "OUTCOME_UNKNOWN", message: "Stored webhook work is invalid." }),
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
  yield* tx.update(tables.synza_stripe_webhook_event, eventRowId, {
    ...clearedWork,
    // Retain terminal evidence only, not historical processing identities.
    invoiceId: row.type === "invoice.deleted" ? row.invoiceId : null,
    paymentMethodId: row.type === "payment_method.detached" ? row.paymentMethodId : null,
    status: "processed",
    claimId: null,
    claimedAt: null,
    blockedReason: null,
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
