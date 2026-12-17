/* Claim a Stripe event and accept its effects with receipt completion. */
import { Cause, Data, DateTime, Effect, Option } from "effect";
import type { Redacted } from "effect";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";

import { AcceptanceUnknown, billingTransaction } from "synza/provider";

import type { app } from "#jazz/bindings/jazz.generated.ts";

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const processWebhook = Effect.fnUntraced(function* <B, F, A = never, E = never>(
  db: JazzDb,
  tables: WebhookTables,
  event: { readonly id: string; readonly type: string },
  resource: { readonly id: string; readonly object: string },
  work:
    | ((tx: JazzTransaction) => Effect.Effect<B, F>)
    | {
        read: Effect.Effect<A, E>;
        accept: (tx: JazzTransaction, evidence: A) => Effect.Effect<B, F>;
      },
) {
  const receipts = tables.synza_stripe_webhook_event;
  const claimed = yield* billingTransaction(db, claim).pipe(Effect.mapError(acceptanceError));
  if (Option.isNone(claimed)) return Option.none<B>();
  const { receiptId, attemptCount } = claimed.value;
  if (typeof work === "function") return yield* commit(work);
  const evidence = yield* work.read.pipe(
    Effect.onErrorFilter(Cause.findError, (error) => recordFailure(error, "PROVIDER_READ")),
  );
  return yield* commit((tx) => work.accept(tx, evidence));

  function commit(accept: (tx: JazzTransaction) => Effect.Effect<B, F>) {
    return billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        if (!(yield* ownsClaim(tx))) return yield* new LostClaim({ eventId: event.id });
        const result = yield* accept(tx);
        yield* tx.update(receipts, receiptId, {
          status: "processed",
          processedAt: yield* DateTime.nowAsDate,
        });
        return Option.some(result);
      }),
    ).pipe(
      Effect.mapError(acceptanceError),
      Effect.onErrorFilter(Cause.findError, (error) => recordFailure(error, "LOCAL_ACCEPTANCE")),
    );
  }

  function acceptanceError<G>(error: G | AcceptanceUnknown) {
    return error instanceof AcceptanceUnknown
      ? new UnknownAcceptance({ eventId: event.id, cause: error.cause })
      : error;
  }

  // @lat: [[webhookProcessing#Processing protocol#Receipt transitions]]
  function claim(tx: JazzTransaction) {
    return Effect.gen(function* () {
      const rows = yield* tx.all(receipts.where({ stripeEventId: event.id }));
      const [row] = rows;
      if (rows.length > 1)
        return yield* new InvalidReceipt({
          eventId: event.id,
          reason: { _tag: "DuplicateReceipts" },
        });
      if (row && (row.eventType !== event.type || row.stripeResourceId !== resource.id))
        return yield* new InvalidReceipt({
          eventId: event.id,
          reason: {
            _tag: "ReceiptMismatch",
            field: row.eventType !== event.type ? "type" : "data.object.id",
          },
        });
      if (row?.status === "processed") return Option.none();
      const claimedAt = yield* DateTime.nowAsDate;
      if (row?.status === "processing" && claimedAt.getTime() - row.claimedAt.getTime() < 300_000)
        return yield* new ActiveClaim({ eventId: event.id });
      const attempt = {
        status: "processing" as const,
        claimedAt,
        attemptCount: (row?.attemptCount ?? 0) + 1,
        lastFailureCode: null,
      };
      if (row) {
        yield* tx.update(receipts, row.id, attempt);
        return Option.some({ receiptId: row.id, attemptCount: attempt.attemptCount });
      }
      const inserted = yield* tx.insert(receipts, {
        ...attempt,
        stripeEventId: event.id,
        eventType: event.type,
        stripeResourceId: resource.id,
        payload: resource,
      });
      return Option.some({ receiptId: inserted.id, attemptCount: attempt.attemptCount });
    });
  }

  function ownsClaim(tx: JazzTransaction) {
    return Effect.map(
      tx.one(receipts.where({ id: receiptId })),
      (row) =>
        Option.isSome(row) &&
        row.value.status === "processing" &&
        row.value.attemptCount === attemptCount,
    );
  }

  // @lat: [[webhookProcessing#Failure and continuation]]
  function recordFailure(error: unknown, code: FailureCode) {
    if (
      error instanceof UnknownAcceptance ||
      error instanceof AcceptanceUnknown ||
      error instanceof LostClaim
    )
      return Effect.void;
    return billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        if (!(yield* ownsClaim(tx))) return;
        yield* tx.update(receipts, receiptId, {
          status: "failed",
          lastFailureCode: code,
        });
        const recordedAt = yield* DateTime.nowAsDate;
        yield* tx.insert(tables.synza_activity_log, {
          kind: "webhook.processing_failed",
          recordedAt,
          details: { receiptId, code },
        });
      }),
    ).pipe(Effect.mapError(acceptanceError));
  }
});

type FailureCode = "PROVIDER_READ" | "LOCAL_ACCEPTANCE";
export type WebhookTables = Pick<typeof app, "synza_stripe_webhook_event" | "synza_activity_log">;

class ActiveClaim extends Data.TaggedError("ActiveClaim")<{ eventId: string }> {}
class LostClaim extends Data.TaggedError("LostClaim")<{ eventId: string }> {}
class InvalidReceipt extends Data.TaggedError("InvalidReceipt")<{
  eventId: string;
  reason:
    | { readonly _tag: "DuplicateReceipts" }
    | { readonly _tag: "ReceiptMismatch"; readonly field: string };
}> {}
class UnknownAcceptance extends Data.TaggedError("WebhookAcceptanceUnknown")<{
  eventId: string;
  cause: Redacted.Redacted<JazzError>;
}> {}
