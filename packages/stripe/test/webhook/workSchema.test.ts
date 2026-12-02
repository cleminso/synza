import { assert, it } from "@effect/vitest";
import { Effect } from "effect";

import { decodeWebhookEventInput, type WebhookEvent } from "#webhook/webhook.storage.ts";

import { emptyWebhookWork, processingInput } from "../fixtures/billing.fixture.ts";

const row = {
  ...emptyWebhookWork,
  id: "webhook_native",
  eventId: processingInput.eventId,
  type: "invoice.updated",
  accountId: processingInput.accountId,
  livemode: processingInput.livemode,
  apiVersion: processingInput.apiVersion,
  status: "pending",
  claimId: null,
  claimedAt: null,
  attemptCount: 0,
  blockedReason: null,
  receivedAt: new Date(1_000),
  workKind: "upgrade",
  stripeCustomerId: "cus_native",
  subscriptionId: "sub_native",
  invoiceId: null,
  paymentMethodId: null,
  operationId: "",
  planVersionId: "",
  metadataRequestId: "",
} as const satisfies WebhookEvent;

it.effect("preserves null invoice and empty upgrade metadata from native columns", () =>
  Effect.gen(function* () {
    const input = yield* decodeWebhookEventInput(row);
    assert(input.kind === "upgrade");
    assert.isNull(input.invoiceId);
    assert.strictEqual(input.operationId, "");
    assert.strictEqual(input.planVersionId, "");
    assert.strictEqual(input.metadataRequestId, "");
    assert.isNull(input.requestKey);
  }),
);

it.effect.each(["operationId", "planVersionId", "metadataRequestId"] as const)(
  "rejects empty schedule metadata in native %s",
  (field) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        decodeWebhookEventInput({
          ...row,
          operationId: null,
          planVersionId: null,
          metadataRequestId: null,
          workKind: "schedule",
          type: "subscription_schedule.updated",
          scheduleId: "sub_sched_native",
          [field]: "",
        }),
      );
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
    }),
);

it.effect("preserves explicitly absent schedule correlation from native columns", () =>
  Effect.gen(function* () {
    const input = yield* decodeWebhookEventInput({
      ...row,
      workKind: "schedule",
      type: "subscription_schedule.updated",
      scheduleId: "sub_sched_native",
      subscriptionId: null,
      releasedSubscriptionId: null,
      operationId: null,
      planVersionId: null,
      metadataRequestId: null,
    });
    assert(input.kind === "schedule");
    assert.isNull(input.subscriptionId);
    assert.isNull(input.releasedSubscriptionId);
    assert.isNull(input.operationId);
    assert.isNull(input.planVersionId);
    assert.isNull(input.metadataRequestId);
    assert.isNull(input.requestKey);
  }),
);
