import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, JazzWriteRejected, type JazzDb } from "jazz-tools/effect";

import { SynzaError } from "synza";

import {
  claimWebhookEvent,
  recordWebhookFailure,
  webhookAttemptLimit,
  webhookClaimLeaseMilliseconds,
} from "#webhook/attempts.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";
import { decodeWebhookEventInput } from "#webhook/webhook.storage.ts";

import {
  assertCompactedWebhookWork,
  billingState,
  emptyWebhookWork,
  openWebhookStore,
  processingInput,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Real Jazz memory acceptance. No processor, ingress, or provider execution.
describe("Webhook attempt acceptance", () => {
  it.effect("claims due work once under competition and preserves receipt evidence", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      const before = yield* billingState(db);
      const attempts = yield* Effect.all(
        [claimWebhookEvent(options, receipt), claimWebhookEvent(options, receipt)],
        { concurrency: "unbounded" },
      );
      const accepted = attempts.filter((attempt) => attempt !== null);
      assert.lengthOf(accepted, 1);
      const claim = accepted[0]!;
      assert.strictEqual(claim.eventRowId, receipt.eventRowId);
      assert.isNotEmpty(claim.claimId);
      const after = yield* billingState(db);
      assert.deepStrictEqual(after, {
        ...before,
        webhookEvents: [
          {
            ...before.webhookEvents[0]!,
            status: "processing",
            claimId: claim.claimId,
            claimedAt: new Date(1_000),
            attemptCount: 1,
          },
        ],
      });
    }),
  );

  it.effect("claims pending work immediately and fences the replaced worker at lease expiry", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      yield* TestClock.setTime(2_000);
      const original = yield* claimWebhookEvent(options, receipt);
      assert.isNotNull(original);
      const claimed = yield* billingState(db);
      yield* TestClock.setTime(2_000 + webhookClaimLeaseMilliseconds - 1);
      assert.isNull(yield* claimWebhookEvent(options, receipt));
      assert.deepStrictEqual(yield* billingState(db), claimed);
      yield* TestClock.setTime(2_000 + webhookClaimLeaseMilliseconds);
      const replacement = yield* claimWebhookEvent(options, receipt);
      assert.isNotNull(replacement);
      assert.notStrictEqual(replacement!.claimId, original!.claimId);
      const replaced = yield* billingState(db);
      assert.deepStrictEqual(replaced, {
        ...claimed,
        webhookEvents: [
          {
            ...claimed.webhookEvents[0]!,
            claimId: replacement!.claimId,
            claimedAt: new Date(2_000 + webhookClaimLeaseMilliseconds),
            attemptCount: 2,
          },
        ],
      });
      const error = yield* Effect.flip(
        recordWebhookFailure(options, {
          ...original!,
          failure: "evidence_unavailable",
        }),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), replaced);
    }),
  );

  it.effect.each(["evidence_unavailable", "processing_failed"] as const)(
    "blocks $0 without treating it as safe retry",
    (failure) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const db = yield* openWebhookStore();
        const options = { db, tables: app };
        const receipt = yield* receiveWebhookEvent(options, processingInput);
        const claim = yield* claimWebhookEvent(options, receipt);
        assert.isNotNull(claim);
        const before = yield* billingState(db);
        assert.deepStrictEqual(yield* recordWebhookFailure(options, { ...claim!, failure }), {
          status: "blocked",
        });
        const after = yield* billingState(db);
        const row = after.webhookEvents[0]!;
        assert.strictEqual(row.blockedReason, failure);
        assert.isFalse(Object.hasOwn(row, "error"));
        assert.deepStrictEqual(after, {
          ...before,
          webhookEvents: [
            {
              ...before.webhookEvents[0]!,
              status: "blocked",
              blockedReason: failure,
              claimId: null,
              claimedAt: null,
            },
          ],
        });
        assert.isNull(yield* claimWebhookEvent(options, receipt));
        const error = yield* Effect.flip(recordWebhookFailure(options, { ...claim!, failure }));
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "CONFLICT");
        assert.deepStrictEqual(yield* billingState(db), after);
      }),
  );

  it.effect("blocks exhausted expired work without granting another attempt", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      const claim = yield* claimWebhookEvent(options, receipt);
      assert.isNotNull(claim);
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
          attemptCount: webhookAttemptLimit,
        }),
      );
      const before = yield* billingState(db);
      assert.isNull(yield* claimWebhookEvent(options, receipt));
      assert.deepStrictEqual(yield* billingState(db), before);
      const now = 1_000 + webhookClaimLeaseMilliseconds;
      yield* TestClock.setTime(now);
      assert.isNull(yield* claimWebhookEvent(options, receipt));
      const after = yield* billingState(db);
      const row = after.webhookEvents[0]!;
      assert.isFalse(Object.hasOwn(row, "error"));
      assert.deepStrictEqual(after, {
        ...before,
        webhookEvents: [
          {
            ...before.webhookEvents[0]!,
            status: "blocked",
            claimId: null,
            claimedAt: null,
            blockedReason: "retry_exhausted",
          },
        ],
      });
    }),
  );

  // @lat: [[stripeSchema#Stripe tables#Webhook event]]
  it.effect("preserves unfinished native work with missing facts instead of claiming it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      // Nullable work columns cannot establish complete recovery facts.
      const legacy = yield* db.serializableTransaction((tx) =>
        tx.insert(app.synza_stripe_webhook_event, {
          eventId: processingInput.eventId,
          type: processingInput.type,
          apiVersion: processingInput.apiVersion,
          accountId: processingInput.accountId,
          livemode: processingInput.livemode,
          status: "pending",
          receivedAt: new Date(1_000),
        }),
      );
      const before = yield* billingState(db);
      assert.isNull(before.webhookEvents[0]!.workKind);
      const error = yield* Effect.flip(claimWebhookEvent(options, { eventRowId: legacy.id }));
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("rejects duplicate event identities and invalid state without writing", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
          claimId: "invalid-pending-claim",
        }),
      );
      const invalid = yield* billingState(db);
      const invalidError = yield* Effect.flip(claimWebhookEvent(options, receipt));
      assert(invalidError instanceof SynzaError);
      assert.strictEqual(invalidError.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), invalid);
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, { claimId: null });
          yield* tx.insert(app.synza_stripe_webhook_event, {
            eventId: processingInput.eventId,
            type: processingInput.type,
            apiVersion: processingInput.apiVersion,
            accountId: processingInput.accountId,
            livemode: processingInput.livemode,
            status: "pending",
            receivedAt: new Date(1_000),
          });
        }),
      );
      const duplicate = yield* billingState(db);
      assert.lengthOf(duplicate.webhookEvents, 2);
      const duplicateError = yield* Effect.flip(claimWebhookEvent(options, receipt));
      assert(duplicateError instanceof SynzaError);
      assert.strictEqual(duplicateError.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), duplicate);
    }),
  );

  it.effect("does not revoke an expired owner until replacement or failure acceptance", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      const claim = yield* claimWebhookEvent(options, receipt);
      assert.isNotNull(claim);
      yield* TestClock.setTime(1_000 + webhookClaimLeaseMilliseconds);
      assert.deepStrictEqual(
        yield* recordWebhookFailure(options, { ...claim!, failure: "evidence_unavailable" }),
        { status: "blocked" },
      );
      assert.strictEqual(
        (yield* billingState(db)).webhookEvents[0]!.blockedReason,
        "evidence_unavailable",
      );
    }),
  );

  it.effect("does not acquire processed work or let an old failure replace completion", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      const claim = yield* claimWebhookEvent(options, receipt);
      assert.isNotNull(claim);
      // Completed-state fixture only. Successful billing reconciliation is not
      // under test and must never be inferred from this seeded completion.
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
          status: "processed",
          ...emptyWebhookWork,
          claimId: null,
          claimedAt: null,
        }),
      );
      const completed = yield* billingState(db);
      assertCompactedWebhookWork(completed.webhookEvents[0]!);
      yield* TestClock.setTime(2_000 + webhookClaimLeaseMilliseconds);
      assert.isNull(yield* claimWebhookEvent(options, receipt));
      const error = yield* Effect.flip(
        recordWebhookFailure(options, {
          ...claim!,
          failure: "evidence_unavailable",
        }),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), completed);
    }),
  );

  // @lat: [[storage#Jazz transaction acceptance]]
  it.effect("reevaluates after a confirmed conflict and counts one accepted attempt", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      let calls = 0;
      const conflicting: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          Effect.suspend(() => {
            calls++;
            // Error double inside native transaction: the first staged claim
            // rolls back. This does not simulate authority transport.
            return calls === 1
              ? db.serializableTransaction((tx) =>
                  body(tx).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new JazzWriteRejected({
                          transactionId: "injected-conflict",
                          code: "serialization_conflict",
                          reason: "Injected confirmed conflict.",
                        }),
                      ),
                    ),
                  ),
                )
              : db.serializableTransaction(body);
          }),
      };
      const claim = yield* claimWebhookEvent({ db: conflicting, tables: app }, receipt);
      assert.isNotNull(claim);
      assert.strictEqual(calls, 2);
      const row = (yield* billingState(db)).webhookEvents[0]!;
      assert.strictEqual(row.attemptCount, 1);
      assert.strictEqual(row.claimId, claim!.claimId);
    }),
  );

  it.effect.each(["claim", "failure"] as const)(
    "propagates lost confirmation of accepted $0 without blind retry",
    (operation) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const db = yield* openWebhookStore();
        const options = { db, tables: app };
        const receipt = yield* receiveWebhookEvent(options, processingInput);
        const initialClaim =
          operation === "failure" ? yield* claimWebhookEvent(options, receipt) : null;
        let calls = 0;
        const uncertain: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            Effect.suspend(() => {
              calls++;
              // Accepted-write/lost-confirmation double. Native storage accepts the
              // change before this injected wait error; real transport is not used.
              return db.serializableTransaction(body).pipe(
                Effect.andThen(
                  Effect.fail(
                    new JazzError({
                      operation: "serializableTransaction",
                      cause: new Error("Injected lost confirmation."),
                    }),
                  ),
                ),
              );
            }),
        };
        const error = yield* operation === "claim"
          ? Effect.flip(claimWebhookEvent({ db: uncertain, tables: app }, receipt))
          : Effect.flip(
              recordWebhookFailure(
                { db: uncertain, tables: app },
                {
                  ...initialClaim!,
                  failure: "evidence_unavailable",
                },
              ),
            );
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.strictEqual(calls, 1);
        const accepted = yield* billingState(db);
        const row = accepted.webhookEvents[0]!;
        assert.strictEqual(row.attemptCount, 1);
        assert.strictEqual(row.status, operation === "claim" ? "processing" : "blocked");
        assert.deepStrictEqual(yield* decodeWebhookEventInput(row), processingInput);
        assert.isNull(yield* claimWebhookEvent(options, receipt));
        assert.deepStrictEqual(yield* billingState(db), accepted);
      }),
  );

  it.effect(
    "rolls back failure evidence and preserves ownership after confirmed write rejection",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const db = yield* openWebhookStore();
        const options = { db, tables: app };
        const receipt = yield* receiveWebhookEvent(options, processingInput);
        const claim = yield* claimWebhookEvent(options, receipt);
        assert.isNotNull(claim);
        const before = yield* billingState(db);
        let calls = 0;
        const rejecting: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            Effect.suspend(() => {
              calls++;
              return db.serializableTransaction((tx) =>
                body(tx).pipe(
                  Effect.andThen(
                    Effect.fail(
                      new JazzWriteRejected({
                        transactionId: "injected-rejection",
                        code: "permission_denied",
                        reason: "Injected confirmed rejection.",
                      }),
                    ),
                  ),
                ),
              );
            }),
        };
        const error = yield* Effect.flip(
          recordWebhookFailure(
            { db: rejecting, tables: app },
            {
              ...claim!,
              failure: "evidence_unavailable",
            },
          ),
        );
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "INTERNAL_ERROR");
        assert.strictEqual(calls, 1);
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.deepStrictEqual(
          yield* recordWebhookFailure(options, { ...claim!, failure: "evidence_unavailable" }),
          { status: "blocked" },
        );
      }),
  );
});
