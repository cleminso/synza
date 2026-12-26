/* Accept a verified event and its required billing effects together. */
import { Array, Cause, Data, DateTime, Effect, Option, Predicate } from "effect";
import type { Redacted } from "effect";
import type { JazzDb, JazzError, JazzTransaction } from "jazz-tools/effect";

import { AcceptanceUnknown, billingTransaction } from "synza/provider";
import type { BillingReads } from "synza/provider";

import type { app, SynzaStripeWebhookEvent } from "#jazz/bindings/jazz.generated.ts";

import { diagnosticPayload } from "./diagnostics.ts";
import type { Delivery } from "./verification.ts";

// @lat: [[webhookProcessing#Receipt and effect acceptance]]
export const processWebhook = Effect.fnUntraced(function* <B, F, A = never, E = never>(
  db: JazzDb,
  tables: WebhookTables,
  event: Delivery,
  resourceId: string,
  work:
    | ((tx: JazzTransaction) => Effect.Effect<B, F>)
    | {
        read: Effect.Effect<A, E>;
        rejected?: (evidence: A, error: unknown) => Effect.Effect<void, E>;
        accept: (tx: JazzTransaction, evidence: A) => Effect.Effect<B, F>;
      },
) {
  const receipts = tables.synza_stripe_webhook_event;
  const firstObservedAt = yield* DateTime.nowAsDate;
  const identity = { stripeEventId: event.id, eventType: event.type, stripeResourceId: resourceId };
  const receipt = Effect.fnUntraced(function* (reader: BillingReads, options?: { tier: "remote" }) {
    const query = receipts
      .where({ stripeEventId: event.id })
      .select("id", "eventType", "stripeResourceId", "status", "attemptCount")
      .limit(2);
    const rows = yield* reader.all(query, options);
    const row = Array.head(rows);
    if (
      rows.length > 1 ||
      (Option.isSome(row) &&
        (row.value.eventType !== event.type || row.value.stripeResourceId !== resourceId))
    )
      return yield* new InvalidReceipt({ eventId: event.id });
    return row;
  });

  if (typeof work === "function") return yield* commit(work);
  const prior = yield* receipt(db, { tier: "remote" });
  if (Option.isSome(prior) && prior.value.status === "processed") return Option.none<B>();
  const evidence = yield* work.read.pipe(Effect.onErrorFilter(Cause.findError, recordFailure));
  return yield* commit((tx) => work.accept(tx, evidence)).pipe(
    Effect.tapCauseFilter(Cause.findError, (error, cause) =>
      work.rejected && !(error instanceof UnknownAcceptance) && !(error instanceof InvalidReceipt)
        ? preserveWebhookFailure(cause, work.rejected(evidence, error))
        : Effect.void,
    ),
  );

  function commit(accept: (tx: JazzTransaction) => Effect.Effect<B, F>) {
    return billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const row = yield* receipt(tx);
        if (Option.isSome(row) && row.value.status === "processed") return Option.none<B>();
        const result = yield* accept(tx);
        const processedAt = yield* DateTime.nowAsDate;
        yield* recordOutcome(tx, row, {
          status: "processed",
          processedAt,
          lastFailureCode: null,
          failedAt: null,
        });
        return Option.some(result);
      }),
    ).pipe(Effect.mapError(acceptanceError), Effect.onErrorFilter(Cause.findError, recordFailure));
  }

  // @lat: [[webhookProcessing#Processing protocol#Receipt transitions]]
  function recordFailure(error: unknown) {
    if (
      error instanceof UnknownAcceptance ||
      error instanceof AcceptanceUnknown ||
      error instanceof InvalidReceipt
    )
      return Effect.void;
    return billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        const row = yield* receipt(tx);
        if (Option.isSome(row) && row.value.status === "processed") return;
        const failedAt = yield* DateTime.nowAsDate;
        yield* recordOutcome(tx, row, {
          status: "failed",
          failedAt,
          lastFailureCode: failureCode(error),
        });
      }),
    ).pipe(Effect.mapError(acceptanceError));
  }

  // @lat: [[webhookProcessing#Operator diagnostics]]
  function recordOutcome(
    tx: JazzTransaction,
    row: Option.Option<Pick<SynzaStripeWebhookEvent, "id" | "attemptCount">>,
    outcome:
      | { status: "processed"; processedAt: Date; lastFailureCode: null; failedAt: null }
      | { status: "failed"; failedAt: Date; lastFailureCode: string },
  ) {
    if (Option.isSome(row))
      return tx.update(receipts, row.value.id, {
        ...outcome,
        attemptCount: row.value.attemptCount + 1,
      });
    return tx.insert(receipts, {
      ...identity,
      ...outcome,
      firstObservedAt,
      attemptCount: 1,
      payload: diagnosticPayload(event.data.object),
    });
  }

  function acceptanceError<G>(error: G | AcceptanceUnknown) {
    return error instanceof AcceptanceUnknown
      ? new UnknownAcceptance({ eventId: event.id, cause: error.cause })
      : error;
  }
});

// @lat: [[webhookProcessing#Failure and continuation]]
// The acceptance cause can already contain a failed receipt write.
export function preserveWebhookFailure<E, F>(
  cause: Cause.Cause<E>,
  restriction: Effect.Effect<void, F>,
) {
  return restriction.pipe(
    Effect.catchCause((failure) => Effect.failCause(Cause.combine(cause, failure))),
  );
}

// @lat: [[webhookProcessing#Retention and removal]]
export function hasDetachmentReceipt(
  tx: JazzTransaction,
  tables: WebhookTables,
  stripeResourceId: string,
) {
  const query = tables.synza_stripe_webhook_event
    .where({ stripeResourceId, eventType: "payment_method.detached", status: "processed" })
    .select("id");
  return Effect.map(tx.one(query), Option.isSome);
}

function failureCode(error: unknown) {
  if (Predicate.hasProperty(error, "_tag")) {
    switch (error._tag) {
      case "StripeReadFailed":
        return "PROVIDER_READ";
      case "UnhandledWebhook":
      case "PaymentReferenceConflict":
      case "PaymentNotLocated":
      case "PaymentMatchUnresolved":
      case "CustomerMappingConflict":
      case "InvoiceOwnerConflict":
      case "PurchaseCustomerMappingConflict":
      case "PaymentMethodConflict":
      case "InvalidPurchase":
        return "ATTRIBUTION";
      case "StartUnknown":
        if (
          Predicate.hasProperty(error, "failureCode") &&
          (error.failureCode === "PROVIDER_READ" || error.failureCode === "ATTRIBUTION")
        )
          return error.failureCode;
        return "INVALID_EVIDENCE";
      case "SubscriptionUnknown":
      case "PaymentMismatch":
      case "InvalidStripeResponse":
      case "InvalidWebhookPayload":
        return "INVALID_EVIDENCE";
    }
  }
  return "LOCAL_ACCEPTANCE";
}

type WebhookTables = Pick<typeof app, "synza_stripe_webhook_event">;

export class UnhandledWebhook extends Data.TaggedError("UnhandledWebhook")<{
  eventId: string;
  domain: "invoice" | "subscription" | "subscription_schedule";
}> {}
class InvalidReceipt extends Data.TaggedError("InvalidReceipt")<{ eventId: string }> {}
class UnknownAcceptance extends Data.TaggedError("WebhookAcceptanceUnknown")<{
  eventId: string;
  cause: Redacted.Redacted<JazzError>;
}> {}
