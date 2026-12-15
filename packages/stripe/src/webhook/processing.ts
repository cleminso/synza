/* Claim a Stripe event and commit its effects with the receipt. */
import { Cause, Data, DateTime, Effect, Option, Redacted } from "effect";
import { SecureRandom } from "effect/crypto";
import { JazzError } from "jazz-tools/effect"
import type { JazzDb, JazzTransaction } from "jazz-tools/effect";

import { billingTransaction } from "synza/jazz";

import type { app } from "#jazz/bindings/jazz.generated.ts";

export type WebhookTables = Pick<typeof app, "synza_stripe_webhook_event" | "synza_activity_log">;

class InvalidReceipt extends Data.TaggedError("InvalidReceipt")<{
  eventId: string;
  reason:
    | { readonly _tag: "DuplicateReceipts" }
    | { readonly _tag: "ReceiptMismatch"; readonly field: string };
}> {}
class ActiveClaim extends Data.TaggedError("ActiveClaim")<{ eventId: string }> {}
class LostClaim extends Data.TaggedError("LostClaim")<{ eventId: string }> {}
class UnknownAcceptance extends Data.TaggedError("WebhookAcceptanceUnknown")<{
  eventId: string;
  cause: Redacted.Redacted<JazzError>;
}> {}

function acceptanceError<E>(eventId: string, cause: E) {
  return cause instanceof JazzError && cause.operation === "serializableTransaction"
    ? new UnknownAcceptance({ eventId, cause: Redacted.make(cause) })
    : cause;
}
// @lat: [[webhookProcessing#Processing protocol#Receipt transitions]]
export const processWebhook = Effect.fnUntraced(function* <A, E, F>(
  db: JazzDb,
  tables: WebhookTables,
  event: { readonly id: string; readonly type: string },
  resource: { readonly id: string; readonly object: string },
  read: Effect.Effect<A, E>,
  complete: (tx: JazzTransaction, evidence: A) => Effect.Effect<unknown, F>,
) {
  const receipts = tables.synza_stripe_webhook_event;
  // The project requires Effect's Web Crypto service for claim identities.
  // @effect-diagnostics-next-line unstableApiUsage:off
  const claimId = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4()).pipe(
    // @effect-diagnostics-next-line unstableApiUsage:off
    Effect.provide(SecureRandom.layerWebCrypto),
  );
  const id = yield* billingTransaction(db, (tx) =>
    Effect.gen(function* () {
      const rows = yield* tx.all(receipts.where({ stripeEventId: event.id }));
      const [row] = rows;
      const claimedAt = yield* DateTime.nowAsDate;
      const claim = { claimId, claimedAt, status: "processing" as const };
      if (!row) {
        const inserted = yield* tx.insert(receipts, {
          ...claim,
          stripeEventId: event.id,
          eventType: event.type,
          stripeResourceId: resource.id,
          payload: resource,
          attemptCount: 1,
        });
        return inserted.id;
      }
      if (rows.length !== 1)
        return yield* new InvalidReceipt({
          eventId: event.id,
          reason: { _tag: "DuplicateReceipts" },
        });
      if (row.eventType !== event.type || row.stripeResourceId !== resource.id)
        return yield* new InvalidReceipt({
          eventId: event.id,
          reason: {
            _tag: "ReceiptMismatch",
            field: row.eventType !== event.type ? "type" : "data.object.id",
          },
        });
      if (row.status === "processed") return null;
      if (row.status === "processing" && claimedAt.getTime() - row.claimedAt.getTime() < 300_000)
        return yield* new ActiveClaim({ eventId: event.id });
      yield* tx.update(receipts, row.id, {
        ...claim,
        attemptCount: row.attemptCount + 1,
        lastFailureCode: null,
        processedAt: null,
      });
      return row.id;
    }),
  ).pipe(Effect.mapError((cause) => acceptanceError(event.id, cause)));
  if (id === null) return;

  const withClaim = <G>(work: (tx: JazzTransaction) => Effect.Effect<void, G>) =>
    billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const row = yield* tx.one(receipts.where({ id }));
        if (
          Option.isNone(row) ||
          row.value.status !== "processing" ||
          row.value.claimId !== claimId
        )
          return yield* new LostClaim({ eventId: event.id });
        yield* work(tx);
      }),
    ).pipe(Effect.mapError((cause) => acceptanceError(event.id, cause)));

  // @lat: [[webhookProcessing#Failure and continuation]]
  const failure = (code: "PROVIDER_READ" | "LOCAL_ACCEPTANCE") => (error: unknown) => {
    if (error instanceof UnknownAcceptance || error instanceof LostClaim) return Effect.void;
    return withClaim((tx) =>
      Effect.gen(function* () {
        yield* tx.update(receipts, id, {
          status: "failed",
          claimId: null,
          processedAt: null,
          lastFailureCode: code,
        });
        const recordedAt = yield* DateTime.nowAsDate;
        yield* tx.insert(tables.synza_activity_log, {
          kind: "webhook.processing_failed",
          recordedAt,
          details: { receiptId: id, claimId, code },
        });
      }),
    );
  };

  const evidence = yield* read.pipe(
    Effect.onErrorFilter(Cause.findError, failure("PROVIDER_READ")),
  );
  yield* withClaim((tx) =>
    Effect.gen(function* () {
      yield* complete(tx, evidence);
      const processedAt = yield* DateTime.nowAsDate;
      yield* tx.update(receipts, id, {
        status: "processed",
        processedAt,
        claimId: null,
        lastFailureCode: null,
      });
    }),
  ).pipe(Effect.onErrorFilter(Cause.findError, failure("LOCAL_ACCEPTANCE")));
});
