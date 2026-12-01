import { DateTime, Effect, Schema } from "effect";
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import {
  sameWebhookProcessingInput,
  WebhookProcessingInputSchema,
  WebhookIdentityFields,
  type WebhookProcessingInput,
} from "./processing.schema.ts";
import {
  decodeWebhookEventInput,
  hasValidWebhookState,
  webhookStorageError,
  type WebhookTables,
} from "./webhook.storage.ts";

// Receipt deduplication accepts the additive observation flag without replacing
// retained work. Worker input comparisons remain exact, including that flag.
function sameReceiptInput(original: WebhookProcessingInput, current: WebhookProcessingInput) {
  if (original.kind === "lifecycle" && current.kind === "lifecycle") {
    const { observePaymentDefault: _original, ...retained } = original;
    const { observePaymentDefault: _current, ...received } = current;
    return sameWebhookProcessingInput(retained, received);
  }
  return sameWebhookProcessingInput(original, current);
}

const readReceipt = Effect.fnUntraced(function* (
  tx: JazzTransaction,
  tables: WebhookTables,
  identity: {
    readonly eventId: string;
    readonly type: string;
    readonly apiVersion: string;
    readonly accountId: string;
    readonly livemode: boolean;
  },
) {
  const rows = yield* tx.all(
    tables.synza_stripe_webhook_event.where({ eventId: identity.eventId }),
  );
  if (rows.length > 1)
    return yield* Effect.fail(
      new SynzaError({
        code: "CONFLICT",
        message: "Multiple webhook records have the same event ID.",
      }),
    );
  const existing = rows[0];
  if (
    existing &&
    (!hasValidWebhookState(existing) ||
      existing.type !== identity.type ||
      existing.accountId !== identity.accountId ||
      existing.livemode !== identity.livemode ||
      existing.apiVersion !== identity.apiVersion)
  )
    return yield* Effect.fail(
      new SynzaError({ code: "CONFLICT", message: "Webhook receipt identity differs." }),
    );
  return existing;
});

// Ingress verifies signature, scope, type, and API version before this lookup.
// Completed delivery does not need its old work snapshot to remain decodable.
export const hasProcessedWebhookReceipt = Effect.fnUntraced(function* (
  options: { readonly db: JazzDb; readonly tables: WebhookTables },
  identity: Parameters<typeof readReceipt>[2],
) {
  return yield* billingTransaction(options.db, (tx) =>
    readReceipt(tx, options.tables, identity).pipe(
      Effect.map((row) => row?.status === "processed"),
    ),
  ).pipe(Effect.mapError(webhookStorageError));
});

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Internal receipt of already verified identities. This neither verifies a
// signature nor admits HTTP traffic. No provider calls or billing effects run here.
export const receiveWebhookEvent = Effect.fnUntraced(function* (
  options: {
    readonly db: JazzDb;
    readonly tables: WebhookTables;
  },
  input: WebhookProcessingInput,
): Effect.fn.Return<{ readonly eventRowId: string; readonly duplicate: boolean }, SynzaError> {
  const identity = yield* Schema.decodeEffect(Schema.Struct(WebhookIdentityFields))(input).pipe(
    Effect.mapError(
      () =>
        new SynzaError({ code: "INVALID_INPUT", message: "Webhook processing input is invalid." }),
    ),
  );
  return yield* billingTransaction(options.db, (tx) =>
    Effect.gen(function* () {
      const existing = yield* readReceipt(tx, options.tables, identity);
      if (existing) {
        if (existing.status === "processed") return { eventRowId: existing.id, duplicate: true };
        const original = yield* decodeWebhookEventInput(existing);
        const received = yield* Schema.decodeEffect(WebhookProcessingInputSchema, {
          onExcessProperty: "error",
        })(input).pipe(
          Effect.mapError(
            () =>
              new SynzaError({
                code: "INVALID_INPUT",
                message: "Webhook processing input is invalid.",
              }),
          ),
        );
        if (!sameReceiptInput(original, received))
          return yield* Effect.fail(
            new SynzaError({
              code: "CONFLICT",
              message: "Webhook receipt conflicts with stored work.",
            }),
          );
        // Duplicate receipt cannot reset a claim, retry budget, completion, or
        // first receipt instant. Missing input is not repaired from diagnostics.
        return { eventRowId: existing.id, duplicate: true };
      }
      const processingInput = yield* Schema.decodeEffect(WebhookProcessingInputSchema, {
        onExcessProperty: "error",
      })(input).pipe(
        Effect.mapError(
          () =>
            new SynzaError({
              code: "INVALID_INPUT",
              message: "Webhook processing input is invalid.",
            }),
        ),
      );
      const now = yield* DateTime.nowAsDate;
      const row = yield* tx.insert(options.tables.synza_stripe_webhook_event, {
        ...processingInput,
        status: "pending",
        nextAttemptAt: now,
        attemptCount: 0,
        claimId: null,
        claimedAt: null,
        processedAt: null,
        blockedReason: null,
        error: null,
        receivedAt: now,
        recordedAt: now,
        updatedAt: now,
      });
      return { eventRowId: row.id, duplicate: false };
    }),
  ).pipe(Effect.mapError(webhookStorageError));
});
