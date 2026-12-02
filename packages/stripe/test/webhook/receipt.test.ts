import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { SynzaError } from "synza";

import { claimWebhookEvent } from "#webhook/attempts.ts";
import {
  WebhookProcessingInputSchema,
  type WebhookProcessingInput,
} from "#webhook/processing.schema.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";
import { decodeWebhookEventInput } from "#webhook/webhook.storage.ts";

import {
  billingState,
  emptyWebhookWork,
  openWebhookStore,
  processingInput,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

// Valid stored-state fixtures, not an implementation of claiming or processing.
const states = [
  {
    status: "pending",
    attemptCount: 2,
    claimId: null,
    claimedAt: null,
    blockedReason: null,
  },
  {
    status: "processing",
    attemptCount: 2,
    claimId: "active-claim",
    claimedAt: new Date(2_000),
    blockedReason: null,
  },
  {
    status: "processed",
    attemptCount: 2,
    claimId: null,
    claimedAt: null,
    ...emptyWebhookWork,
    blockedReason: null,
  },
  {
    status: "blocked",
    attemptCount: 2,
    claimId: null,
    claimedAt: null,
    blockedReason: "missing_evidence",
  },
] as const;

// @lat: [[stripeExecution#Processing and recovery decisions]]
// @lat: [[stripeSchema#Stripe tables#Webhook event]]
describe("Durable webhook receipt", () => {
  it.effect.each([
    { type: "payment_method.updated" },
    { kind: "paymentMethod", paymentMethodId: "pm_wrong_kind" },
    { invoiceLines: [] },
  ] as const)("rejects invalid normalized input without storing work: %j", (invalid) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const before = yield* billingState(db);
      const error = yield* Effect.flip(
        receiveWebhookEvent({ db, tables: app }, {
          ...processingInput,
          ...invalid,
        } as WebhookProcessingInput),
      );
      assert.strictEqual(error.code, "INVALID_INPUT");
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.each([
    "subscriptionId",
    "requestKey",
    "operationId",
    "planVersionId",
    "metadataRequestId",
  ] as const)("rejects correlated observation-only invoice %s", (field) => {
    const input = {
      eventId: "evt_correlated_invoice",
      type: "invoice.updated",
      apiVersion: processingInput.apiVersion,
      accountId: processingInput.accountId,
      livemode: false,
      kind: "invoice",
      stripeCustomerId: "cus_local",
      invoiceId: "in_local",
      subscriptionId: null,
      requestKey: null,
      operationId: null,
      planVersionId: null,
      metadataRequestId: null,
      [field]: "correlated",
    };
    assert.throws(() => Schema.decodeUnknownSync(WebhookProcessingInputSchema)(input));
  });

  it.each([
    {
      label: "a missing kind",
      input: { ...processingInput, kind: undefined },
    },
    {
      label: "an obsolete envelope version",
      input: {
        ...processingInput,
        version: 1,
      },
    },
  ])("rejects $label", ({ input }) => {
    const decode = Schema.decodeUnknownSync(WebhookProcessingInputSchema, {
      onExcessProperty: "error",
    });
    assert.throws(() => decode(input));
  });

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
      assert.strictEqual(row.eventId, processingInput.eventId);
      assert.strictEqual(row.type, processingInput.type);
      assert.strictEqual(row.status, "pending");
      assert.strictEqual(row.attemptCount, 0);
      assert.deepStrictEqual(yield* decodeWebhookEventInput(row), processingInput);
      assert.isFalse(Object.hasOwn(row, "kind"));
      assert.strictEqual(row.workKind, processingInput.kind);
      assert.isFalse(Object.hasOwn(row, "work"));
      assert.isFalse(Object.hasOwn(row, "processedAt"));
      assert.isFalse(Object.hasOwn(row, "updatedAt"));
      assert.isFalse(Object.hasOwn(row, "processingInput"));
      assert.isFalse(Object.hasOwn(row, "payload"));
      assert.isFalse(Object.hasOwn(row, "version"));
      assert.isFalse(Object.hasOwn(row, "recordedAt"));
      assert.isFalse(Object.hasOwn(row, "error"));
      assert.isFalse(Object.hasOwn(row, "invoiceLines"));
      assert.deepStrictEqual(row.receivedAt, new Date(1_000));
      assert.isFalse(Object.hasOwn(row, "nextAttemptAt"));
      assert.deepStrictEqual(stored, { ...empty, webhookEvents: [row] });
    }),
  );

  it.effect("stores native invoice work and preserves claimed work on duplicate or conflict", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const db = yield* openWebhookStore();
      const empty = yield* billingState(db);
      const input = {
        kind: "invoice",
        subscriptionId: null,
        operationId: null,
        planVersionId: null,
        metadataRequestId: null,
        requestKey: null,
        eventId: "evt_invoice_deleted",
        type: "invoice.deleted",
        apiVersion: processingInput.apiVersion,
        accountId: processingInput.accountId,
        livemode: false,
        stripeCustomerId: processingInput.stripeCustomerId,
        invoiceId: "in_deleted",
      } as const satisfies WebhookProcessingInput;
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
      const stored = yield* billingState(db);
      assert.lengthOf(stored.webhookEvents, 1);
      const row = stored.webhookEvents[0]!;
      assert.deepStrictEqual(receipt, { eventRowId: row.id, duplicate: false });
      assert.deepStrictEqual(yield* decodeWebhookEventInput(row), input);
      assert.strictEqual(row.status, "pending");
      assert.strictEqual(row.attemptCount, 0);
      assert.deepStrictEqual(stored, { ...empty, webhookEvents: [row] });

      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
          ...states[1],
        }),
      );
      const before = yield* billingState(db);
      yield* TestClock.setTime(3_000);
      const duplicate = yield* receiveWebhookEvent({ db, tables: app }, input);
      assert.deepStrictEqual(duplicate, { eventRowId: receipt.eventRowId, duplicate: true });
      assert.deepStrictEqual(yield* billingState(db), before);

      const error = yield* Effect.flip(
        receiveWebhookEvent(
          { db, tables: app },
          {
            ...input,
            invoiceId: "in_conflicting",
          },
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), before);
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
        }),
      );
      const before = yield* billingState(db);
      yield* TestClock.setTime(3_000);
      const duplicate = yield* receiveWebhookEvent({ db, tables: app }, processingInput);
      assert.deepStrictEqual(duplicate, { eventRowId: receipt.eventRowId, duplicate: true });
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("redelivers a processed receipt without decoding compacted work", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
          ...states[2],
          ...emptyWebhookWork,
        }),
      );
      const before = yield* billingState(db);
      const duplicate = yield* receiveWebhookEvent(options, processingInput);
      assert.deepStrictEqual(duplicate, { eventRowId: receipt.eventRowId, duplicate: true });
      assert.deepStrictEqual(yield* billingState(db), before);
      const changedWork = yield* receiveWebhookEvent(options, {
        ...processingInput,
        subscriptionId: "",
      });
      assert.deepStrictEqual(changedWork, duplicate);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect.each([{ accountId: "acct_other" }, { livemode: true }] as const)(
    "rejects a processed duplicate with mismatched destination %j",
    (destination) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const options = { db, tables: app };
        const receipt = yield* receiveWebhookEvent(options, processingInput);
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
            ...states[2],
            ...emptyWebhookWork,
            invoiceId: null,
            paymentMethodId: null,
          }),
        );
        const before = yield* billingState(db);
        const error = yield* Effect.flip(
          receiveWebhookEvent(options, { ...processingInput, ...destination }),
        );
        assert.strictEqual(error.code, "CONFLICT");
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
            subscriptionId: "sub_conflicting",
          },
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("rejects persisted work fields that do not apply to its kind", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
          paymentMethodId: "pm_inapplicable",
        }),
      );
      const before = yield* billingState(db);
      const error = yield* Effect.flip(claimWebhookEvent(options, receipt));
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(before.webhookEvents[0]!.status, "pending");
      assert.strictEqual(before.webhookEvents[0]!.attemptCount, 0);
    }),
  );

  it.effect("rejects a valid work tag that disagrees with the native event type", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const options = { db, tables: app };
      const receipt = yield* receiveWebhookEvent(options, processingInput);
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
          ...emptyWebhookWork,
          workKind: "paymentMethod",
          paymentMethodId: "pm_wrong_event",
        }),
      );
      const before = yield* billingState(db);
      const error = yield* Effect.flip(claimWebhookEvent(options, receipt));
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect.each(["invoice", "paymentMethod"] as const)(
    "rejects a processed $0 receipt whose terminal resource key is missing",
    (kind) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const options = { db, tables: app };
        const identity = {
          eventId: "evt_missing_terminal_key",
          apiVersion: processingInput.apiVersion,
          accountId: processingInput.accountId,
          livemode: processingInput.livemode,
          stripeCustomerId: processingInput.stripeCustomerId,
        };
        const input =
          kind === "invoice"
            ? {
                ...identity,
                kind,
                type: "invoice.deleted" as const,
                invoiceId: "in_deleted",
                subscriptionId: null,
                operationId: null,
                planVersionId: null,
                metadataRequestId: null,
                requestKey: null,
              }
            : {
                ...identity,
                kind,
                type: "payment_method.detached" as const,
                paymentMethodId: "pm_deleted",
              };
        const receipt = yield* receiveWebhookEvent(options, input);
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, {
            ...states[2],
            ...emptyWebhookWork,
            invoiceId: null,
            paymentMethodId: null,
          }),
        );
        const before = yield* billingState(db);
        const error = yield* Effect.flip(receiveWebhookEvent(options, input));
        assert.strictEqual(error.code, "CONFLICT");
        assert.deepStrictEqual(yield* billingState(db), before);
      }),
  );
  it.effect.each([
    { workKind: null },
    { subscriptionId: "sub_inapplicable" },
    { paymentMethodId: null },
  ] as const)("rejects invalid native work during application validation: %j", (work) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const receipt = yield* receiveWebhookEvent(
        { db, tables: app },
        {
          eventId: "evt_native_json",
          apiVersion: processingInput.apiVersion,
          accountId: processingInput.accountId,
          livemode: false,
          type: "payment_method.updated",
          kind: "paymentMethod",
          paymentMethodId: "pm_native",
          stripeCustomerId: null,
        },
      );
      yield* db.serializableTransaction((tx) =>
        tx.update(app.synza_stripe_webhook_event, receipt.eventRowId, work),
      );
      const before = yield* billingState(db);
      const error = yield* Effect.flip(claimWebhookEvent({ db, tables: app }, receipt));
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );
});
