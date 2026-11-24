import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { SynzaError } from "synza";
import { receiveWebhookEvent } from "../../src/webhook/receiveWebhookEvent.ts";
import { WebhookProcessingInputSchema } from "../../src/webhook/webhook.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { billingState, openWebhookStore, processingInput } from "../fixtures/webhook.fixture.ts";

// Valid stored-state fixtures, not an implementation of claiming or processing.
const states = [
  {
    status: "pending",
    attemptCount: 2,
    nextAttemptAt: new Date(5_000),
    claimId: null,
    claimedAt: null,
    processedAt: null,
    blockedReason: null,
    error: "Safe retry diagnostic.",
  },
  {
    status: "processing",
    attemptCount: 2,
    nextAttemptAt: null,
    claimId: "active-claim",
    claimedAt: new Date(2_000),
    processedAt: null,
    blockedReason: null,
    error: null,
  },
  {
    status: "processed",
    attemptCount: 2,
    nextAttemptAt: null,
    claimId: null,
    claimedAt: null,
    processedAt: new Date(2_000),
    blockedReason: null,
    error: null,
  },
  {
    status: "blocked",
    attemptCount: 2,
    nextAttemptAt: null,
    claimId: null,
    claimedAt: null,
    processedAt: null,
    blockedReason: "missing_evidence",
    error: "Safe blocked diagnostic.",
  },
] as const;

// @lat: [[stripeExecution#Processing and recovery decisions]]
// @lat: [[stripeSchema#Stripe tables#Webhook event]]
describe("Durable webhook receipt", () => {
  it.each([
    {
      label: "a missing kind",
      input: { version: 1, webhookIdentities: processingInput.webhookIdentities },
    },
    {
      label: "an unsupported version",
      input: { version: 2, kind: "scheduledFree", webhookIdentities: processingInput.webhookIdentities },
    },
  ])("rejects $label", ({ input }) => {
    const decode = Schema.decodeUnknownSync(WebhookProcessingInputSchema, {
      onExcessProperty: "error",
    });
    assert.throws(() => decode(input));
  });

  it.effect.each([{ kind: "lifecycle" }, { kind: "scheduledFree" }] as const)(
    "rejects a changed kind on a $kind receipt with otherwise equal identities",
    ({ kind }) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const input = { ...processingInput, kind };
        yield* receiveWebhookEvent({ db, tables: app }, input);
        const before = yield* billingState(db);
        const error = yield* Effect.flip(
          receiveWebhookEvent(
            { db, tables: app },
            { ...input, kind: kind === "lifecycle" ? "scheduledFree" : "lifecycle" },
          ),
        );
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "CONFLICT");
        assert.deepStrictEqual(yield* billingState(db), before);
      }),
  );

  it.effect("retains scheduled-Free input and rejects changed notification identity", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const input = {
        version: 1,
        kind: "scheduledFree",
        webhookIdentities: {
          ...processingInput.webhookIdentities,
          type: "customer.subscription.deleted",
        },
      } as const;
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
      const before = yield* billingState(db);
      assert.deepStrictEqual(before.webhookEvents[0]!.processingInput, input);
      assert.deepStrictEqual(yield* receiveWebhookEvent({ db, tables: app }, input), {
        ...receipt,
        duplicate: true,
      });
      const error = yield* Effect.flip(
        receiveWebhookEvent(
          { db, tables: app },
          {
            ...input,
            webhookIdentities: {
              ...input.webhookIdentities,
              type: "customer.subscription.updated",
            },
          },
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("accepts new work as pending with durable recovery input", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const empty = yield* billingState(db);
      const first = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      const stored = yield* billingState(db);
      assert.lengthOf(stored.webhookEvents, 1);
      const row = stored.webhookEvents[0]!;
      assert.deepStrictEqual(first, { eventRowId: row.id, duplicate: false });
      assert.strictEqual(row.eventId, processingInput.webhookIdentities.eventId);
      assert.strictEqual(row.type, processingInput.webhookIdentities.type);
      assert.strictEqual(row.status, "pending");
      assert.strictEqual(row.attemptCount, 0);
      assert.deepStrictEqual(row.processingInput, processingInput);
      assert.deepStrictEqual(row.receivedAt, new Date(1_000));
      assert.deepStrictEqual(row.nextAttemptAt, new Date(1_000));
      assert.deepStrictEqual(stored, { ...empty, webhookEvents: [row] });
    }),
  );

  it.effect.each(states)("preserves a $status receipt on duplicate delivery", (state) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
          ...state,
          updatedAt: new Date(2_000),
        }),
      );
      const before = yield* billingState(db);
      yield* TestClock.setTime(3_000);
      const duplicate = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      assert.deepStrictEqual(duplicate, { eventRowId: receipt.eventRowId, duplicate: true });
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("rejects conflicting input for the same event without changing stored work", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      const before = yield* billingState(db);
      yield* TestClock.setTime(3_000);
      const error = yield* Effect.flip(
        receiveWebhookEvent(
          { db, tables: app },
          {
            ...processingInput,
            webhookIdentities: {
              ...processingInput.webhookIdentities,
              subscriptionId: "sub_conflicting",
            },
          },
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );
});
