import { Clock, Deferred, Effect, Fiber } from "effect";
import { createJazz, memory } from "jazz-tools/backend";
import { Jazz, JazzError, JazzWriteRejected, type JazzDb } from "jazz-tools/effect";
import { afterEach, describe, expect, it } from "vitest";

import { SynzaError } from "synza/error";
import { billingTransaction } from "synza/jazz";

import { app } from "../../src/jazz/managed-app/jazz.generated.ts";
import permissions from "../../src/jazz/managed-app/jazz.permissions.json" with { type: "json" };
import { stripeApiVersion } from "../../src/provider/requestPolicy.ts";
import {
  claimWebhookEvent,
  claimWebhookEventForMaintenance,
  markWebhookProcessed,
  readWebhookClaim,
  recordWebhookFailure,
  webhookCompletionError,
  webhookFailureEvidence,
  webhookPublicError,
  webhookStorageError,
} from "../../src/webhooks/inbox.ts";
import { receiveWebhookEvent } from "../../src/webhooks/receipt.ts";

const opened: ReturnType<typeof createJazz>[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((jazz) => jazz.close()));
});

async function fixture() {
  const jazz = createJazz({ app, permissions, store: memory() });
  opened.push(jazz);
  await jazz.ready();
  return { db: Jazz.fromDb(jazz.db), tables: app };
}

const input = {
  eventId: "evt_detached",
  type: "payment_method.detached",
  apiVersion: stripeApiVersion,
  accountId: "acct_test",
  livemode: false,
  kind: "paymentMethod",
  paymentMethodId: "pm_test",
  stripeCustomerId: null,
} as const;

describe("durable inbox", () => {
  it("deduplicates concurrent receipts and retains the first work and claim", async () => {
    const options = await fixture();
    const receipts = await Promise.all([
      Effect.runPromise(receiveWebhookEvent(options, input)),
      Effect.runPromise(receiveWebhookEvent(options, input)),
    ]);
    expect(receipts[0].eventRowId).toBe(receipts[1].eventRowId);
    expect(receipts.filter((receipt) => !receipt.duplicate)).toHaveLength(1);
    const claim = await Effect.runPromise(claimWebhookEvent(options, receipts[0]));
    expect(claim).not.toBeNull();
    const before = await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event));
    await Effect.runPromise(receiveWebhookEvent(options, input));
    const after = await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event));
    expect(after).toEqual(before);
    await expect(
      Effect.runPromise(
        receiveWebhookEvent(options, {
          ...input,
          paymentMethodId: "pm_other",
        }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await Effect.runPromise(options.db.all(app.synza_stripe_payment_method))).toEqual([]);
  });

  it("rejects stale tokens and completes terminal evidence without retaining work", async () => {
    const options = await fixture();
    const receipt = await Effect.runPromise(receiveWebhookEvent(options, input));
    const claim = (await Effect.runPromise(claimWebhookEvent(options, receipt)))!;
    await expect(
      Effect.runPromise(
        recordWebhookFailure(options, {
          ...claim,
          claimId: "stale",
          failure: "processing_failed",
        }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await Effect.runPromise(
      billingTransaction(options.db, (tx) =>
        readWebhookClaim(tx, app, claim).pipe(
          Effect.andThen(markWebhookProcessed(tx, app, receipt.eventRowId)),
        ),
      ),
    );
    const [row] = await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event));
    expect(row).toMatchObject({
      status: "processed",
      workKind: null,
      claimId: null,
      attemptCount: 1,
      paymentMethodId: "pm_test",
      stripeCustomerId: null,
    });
    expect(await Effect.runPromise(receiveWebhookEvent(options, input))).toEqual({
      eventRowId: receipt.eventRowId,
      duplicate: true,
    });
    expect(await Effect.runPromise(claimWebhookEvent(options, receipt))).toBeNull();
  });

  it("maintenance preserves blocked identity and never takes an active claim", async () => {
    const options = await fixture();
    const receipt = await Effect.runPromise(receiveWebhookEvent(options, input));
    const claim = (await Effect.runPromise(claimWebhookEvent(options, receipt)))!;
    const maintenance = {
      ...receipt,
      eventId: input.eventId,
      accountId: input.accountId,
      livemode: false,
      expectedAttemptCount: 1,
    };
    await expect(
      Effect.runPromise(claimWebhookEventForMaintenance(options, maintenance)),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await Effect.runPromise(
      recordWebhookFailure(options, {
        ...claim,
        failure: "evidence_unavailable",
      }),
    );
    const next = await Effect.runPromise(claimWebhookEventForMaintenance(options, maintenance));
    expect(next?.claimId).not.toBe(claim.claimId);
    const [row] = await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event));
    expect(row).toMatchObject({ attemptCount: 2, paymentMethodId: "pm_test" });
  });

  it("reclaims only expired ownership and blocks exhaustion without erasing evidence", async () => {
    const options = await fixture();
    const receipt = await Effect.runPromise(receiveWebhookEvent(options, input));
    const [original] = await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event));
    let now = 100_000;
    const claimAt = () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const clock = yield* Clock.Clock;
          return yield* claimWebhookEvent(options, receipt).pipe(
            Effect.provideService(
              Clock.Clock,
              Object.assign(Object.create(clock) as Clock.Clock, {
                currentTimeMillis: Effect.sync(() => now),
                currentTimeMillisUnsafe: () => now,
              }),
            ),
          );
        }),
      );
    const first = (await claimAt())!;
    expect(await claimAt()).toBeNull();
    for (let count = 2; count <= 5; count++) {
      now += 60_000;
      const next = (await claimAt())!;
      expect(next.claimId).not.toBe(first.claimId);
    }
    now += 60_000;
    expect(await claimAt()).toBeNull();
    const [row] = await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event));
    expect(row).toMatchObject({
      status: "blocked",
      attemptCount: 5,
      blockedReason: "retry_exhausted",
      claimId: null,
      workKind: "paymentMethod",
      paymentMethodId: "pm_test",
      receivedAt: original.receivedAt,
    });
    await Effect.runPromise(receiveWebhookEvent(options, input));
    expect(await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event))).toEqual([row]);
  });

  it("keeps claim ownership when atomic completion is unknown instead of recording failure", async () => {
    const { processWebhookClaim } = await import("../../src/webhooks/process.ts");
    const { consumePaymentMethodObservation } =
      await import("../../src/payment-methods/observations.ts");
    const options = await fixture();
    const receipt = await Effect.runPromise(receiveWebhookEvent(options, input));
    const claim = (await Effect.runPromise(claimWebhookEvent(options, receipt)))!;
    const db: JazzDb = {
      ...options.db,
      serializableTransaction: (body) =>
        options.db.serializableTransaction((tx) =>
          body({
            ...tx,
            update: (table, id, values, updateOptions) => {
              if (
                typeof values === "object" &&
                values !== null &&
                "status" in values &&
                values.status === "processed"
              )
                return Effect.fail(
                  new JazzError({
                    operation: "serializableTransaction",
                    cause: "Completion verdict unavailable.",
                  }),
                );
              return tx.update(table, id, values, updateOptions);
            },
          }),
        ),
    };
    const completion = await Effect.runPromise(
      consumePaymentMethodObservation(
        {
          ...options,
          db,
          apiKey: "sk_test_unused",
        },
        claim,
      ).pipe(Effect.result),
    );
    expect(completion).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "WebhookCompletionUncertain" },
    });
    await Effect.runPromise(
      processWebhookClaim(
        {
          ...options,
          db,
          apiKey: "sk_test_unused",
        },
        claim,
      ),
    );
    const [row] = await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event));
    expect(row).toMatchObject({
      status: "processing",
      claimId: claim.claimId,
      blockedReason: null,
      paymentMethodId: "pm_test",
      attemptCount: 1,
    });
    expect(await Effect.runPromise(options.db.all(app.synza_stripe_payment_method))).toEqual([]);
  });

  it("preserves unfinished input and claim when completion is interrupted", async () => {
    const { processWebhookClaim } = await import("../../src/webhooks/process.ts");
    const options = await fixture();
    const receipt = await Effect.runPromise(receiveWebhookEvent(options, input));
    const claim = (await Effect.runPromise(claimWebhookEvent(options, receipt)))!;
    await Effect.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const db: JazzDb = {
          ...options.db,
          serializableTransaction: (body) =>
            options.db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: (table, id, values, updateOptions) => {
                  if (
                    typeof values === "object" &&
                    values !== null &&
                    "status" in values &&
                    values.status === "processed"
                  )
                    return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
                  return tx.update(table, id, values, updateOptions);
                },
              }),
            ),
        };
        const fiber = yield* Effect.forkChild(
          processWebhookClaim(
            {
              ...options,
              db,
              apiKey: "sk_test_unused",
            },
            claim,
          ),
        );
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
      }),
    );
    const [row] = await Effect.runPromise(options.db.all(app.synza_stripe_webhook_event));
    expect(row).toMatchObject({
      status: "processing",
      claimId: claim.claimId,
      blockedReason: null,
      workKind: "paymentMethod",
      paymentMethodId: "pm_test",
    });
  });
});

describe("inbox failure evidence", () => {
  it("does not infer native storage failure from arbitrary tagged values", () => {
    expect(webhookStorageError({ _tag: "PrivateFailure" }).code).toBe("INTERNAL_ERROR");
    const spoofed = webhookCompletionError({
      _tag: "JazzError",
      operation: "serializableTransaction",
    });
    expect(spoofed).toMatchObject({ code: "INTERNAL_ERROR" });
    expect(webhookFailureEvidence(spoofed)).toBeUndefined();
  });

  it("does not turn a confirmed authority rejection into uncertain completion", () => {
    const rejected = webhookCompletionError(
      new JazzWriteRejected({
        transactionId: "transaction_test",
        code: "transaction_conflict",
        reason: "conflict",
      }),
    );
    expect(rejected).toBeInstanceOf(SynzaError);
    expect(rejected).toMatchObject({ code: "CONFLICT" });
    expect(webhookFailureEvidence(rejected)).toBeUndefined();
  });

  it("distinguishes missing provider evidence from uncertain authority completion", () => {
    const missing = new SynzaError({
      code: "OUTCOME_UNKNOWN",
      message: "Required evidence is unavailable.",
    });
    expect(webhookCompletionError(missing)).toBe(missing);
    expect(webhookFailureEvidence(missing)?._tag).toBe("WebhookEvidenceUnavailable");
    const uncertain = webhookCompletionError(
      new JazzError({
        operation: "serializableTransaction",
        cause: "unavailable",
      }),
    );
    expect(uncertain).toMatchObject({ _tag: "WebhookCompletionUncertain" });
    expect(uncertain).not.toBeInstanceOf(SynzaError);
    expect(webhookCompletionError(uncertain)).toBe(uncertain);
    expect(webhookPublicError(uncertain).code).toBe("OUTCOME_UNKNOWN");
    expect(webhookFailureEvidence(uncertain)?._tag).toBe("WebhookCompletionUncertain");
  });
});
