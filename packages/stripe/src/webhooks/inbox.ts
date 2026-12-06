import { Data, DateTime, Effect, Option, Schema, Struct } from "effect";
import type { QueryBuilder, TableProxy } from "jazz-tools";
import { JazzError, JazzWriteRejected, type JazzDb, type JazzTransaction } from "jazz-tools/effect";

import { CustomerError } from "synza/customer";
import { billingStorageErrorCode, SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";
import { PurchaseError } from "synza/subscription";

import {
  WebhookProcessingInputSchema,
  WebhookIdentityFields,
  sameWebhookProcessingInput,
  type WebhookProcessingInput,
} from "./input.ts";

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
  const schema = WebhookProcessingInputSchema.members.find((schema) =>
    Schema.is(schema.fields.kind)(row.workKind),
  );
  if (!schema) return undefined;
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
    if (Object.hasOwn(schema.fields, key)) facts[key] = value;
    else if (value !== null) return undefined;
  }
  return { schema, facts };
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
  const processing = processingFacts(row);
  if (!processing)
    return yield* Effect.fail(
      new SynzaError({ code: "OUTCOME_UNKNOWN", message: "Stored webhook work is invalid." }),
    );
  const schema: Schema.Codec<WebhookProcessingInput> = processing.schema;
  const processingInput = yield* Schema.decodeUnknownEffect(schema, {
    onExcessProperty: "error",
  })(processing.facts).pipe(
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
  return { status: "processing" as const, row, processingInput: current.processingInput };
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// The supplied transaction owns acceptance. The callback must contain only database
// work: claim validation, domain effects, and completion share one authority verdict.
export const acceptWebhookClaim = Effect.fnUntraced(function* <A, E>(
  tx: JazzTransaction,
  tables: WebhookTables,
  claim: { readonly eventRowId: string; readonly claimId: string },
  expectedInput: WebhookProcessingInput,
  acceptDomain: (tx: JazzTransaction) => Effect.Effect<A, E>,
): Effect.fn.Return<Option.Option<A>, E | SynzaError | JazzError> {
  const current = yield* readWebhookClaim(tx, tables, claim);
  if (current.status === "processed") return Option.none<A>();
  if (!sameWebhookProcessingInput(expectedInput, current.processingInput))
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Stored webhook input changed." }),
    );
  const result = yield* acceptDomain(tx);
  yield* markWebhookProcessed(tx, tables, current.row);
  return Option.some(result);
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// The caller verifies ownership and input, then accepts billing effects and this
// completion in the same transaction. Keep authority-error mapping at that boundary.
export const markWebhookProcessed = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: WebhookTables,
  row: WebhookEvent,
) {
  yield* tx.update(tables.synza_stripe_webhook_event, row.id, {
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
  if (error instanceof JazzError || error instanceof JazzWriteRejected)
    return new SynzaError({
      code: billingStorageErrorCode(error),
      message: "The billing store did not confirm webhook work.",
    });
  return new SynzaError({ code: "INTERNAL_ERROR", message: "Webhook processing failed." });
}

// @lat: [[application#Errors and recovery]]
// Keep recovery knowledge separate from the shared public OUTCOME_UNKNOWN code.
class EvidenceUnavailable extends Data.TaggedError("WebhookEvidenceUnavailable")<{
  readonly error: SynzaError;
}> {}
class CompletionUncertain extends Data.TaggedError("WebhookCompletionUncertain")<{
  readonly cause: JazzError;
}> {}

export type WebhookProcessingFailure = SynzaError | EvidenceUnavailable | CompletionUncertain;

export function webhookFailureEvidence(error: WebhookProcessingFailure) {
  if (error instanceof CompletionUncertain || error instanceof EvidenceUnavailable) return error;
  // Consumer entry seam: remaining public unknown failures describe unavailable
  // semantic evidence. Native atomic uncertainty already has its own identity.
  if (error.code === "OUTCOME_UNKNOWN") return new EvidenceUnavailable({ error });
  return undefined;
}

// Only execution boundaries project recovery failures to the public contract.
export function webhookPublicError(error: WebhookProcessingFailure): SynzaError {
  if (error instanceof EvidenceUnavailable) return error.error;
  if (error instanceof CompletionUncertain)
    return new SynzaError({
      code: "OUTCOME_UNKNOWN",
      message: "Webhook completion acceptance requires reconciliation.",
    });
  return error;
}

export function webhookCompletionError(error: unknown): WebhookProcessingFailure {
  if (error instanceof CompletionUncertain || error instanceof EvidenceUnavailable) return error;
  if (error instanceof SynzaError) return error;
  // A failed authority wait does not prove rejection. Preserve the native
  // cause and original receipt until recovery, without a public-code round trip.
  if (error instanceof JazzError && error.operation === "serializableTransaction")
    return new CompletionUncertain({ cause: error });
  if (error instanceof CustomerError || error instanceof PurchaseError)
    return new SynzaError(error);
  // Core completion constructors are private. Only these known native tags
  // establish completion meaning; arbitrary tagged values remain internal errors.
  if (typeof error === "object" && error !== null && "_tag" in error) {
    if (error._tag === "CompletionEvidenceInvalid")
      return new EvidenceUnavailable({
        error: new SynzaError({
          code: "OUTCOME_UNKNOWN",
          message: "The billing evidence did not confirm the subscription change.",
        }),
      });
    if (error._tag === "CompletionConflict")
      return new SynzaError({
        code: "CONFLICT",
        message: "The subscription changed before completion could be accepted.",
      });
  }
  return webhookStorageError(error);
}

export const webhookClaimLeaseMilliseconds = 60_000;
export const webhookAttemptLimit = 5;

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Keep the candidate token across database retries. Expiry permits replacement,
// not a new provider mutation or proof that the former sender stopped.
export const claimWebhookEvent = Effect.fnUntraced(function* (
  options: { readonly db: JazzDb; readonly tables: WebhookTables },
  input: { readonly eventRowId: string },
): Effect.fn.Return<{ readonly eventRowId: string; readonly claimId: string } | null, SynzaError> {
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
// Explicit maintenance adds one attempt. It cannot reset history or replace
// any processing claim. Checkout continuation can mutate Stripe, so is excluded.
export const claimWebhookEventForMaintenance = Effect.fnUntraced(function* (
  options: { readonly db: JazzDb; readonly tables: WebhookTables },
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
      if (
        row.status !== "blocked" ||
        row.attemptCount !== input.expectedAttemptCount ||
        row.attemptCount >= 2_147_483_647
      )
        return yield* Effect.fail(unavailableClaim());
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

type DueWebhookQuery = QueryBuilder<WebhookEvent> & {
  orderBy(column: "receivedAt" | "claimedAt" | "id"): DueWebhookQuery;
  limit(count: number): DueWebhookQuery;
};

export type WebhookDiscoveryTables = WebhookTables & {
  readonly synza_stripe_webhook_event: {
    where(
      filter: { status: "pending" } | { status: "processing"; claimedAt: { lte: Date } },
    ): DueWebhookQuery;
  };
};

// Discovery grants no ownership. Indexed batches keep expired claims reachable.
export const discoverWebhookWork = Effect.fnUntraced(function* (options: {
  readonly db: JazzDb;
  readonly tables: WebhookDiscoveryTables;
}) {
  const now = yield* DateTime.nowAsDate;
  const table = options.tables.synza_stripe_webhook_event;
  const pending = yield* options.db.all(
    table.where({ status: "pending" }).orderBy("receivedAt").orderBy("id").limit(32),
  );
  if (now.getTime() < webhookClaimLeaseMilliseconds) return pending;
  const expired = yield* options.db.all(
    table
      .where({
        status: "processing",
        claimedAt: { lte: new Date(now.getTime() - webhookClaimLeaseMilliseconds) },
      })
      .orderBy("claimedAt")
      .orderBy("id")
      .limit(32),
  );
  return [...expired, ...pending];
});
