import { setImmediate } from "node:timers/promises";

import { assert, describe, it } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";

import { billingTransaction } from "synza/effect";

import { consumeUpgradeNotification } from "#subscription/consumeUpgradeNotification.ts";
import { subscribe } from "#subscription/subscribe.command.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  makeUpgradeTransport,
  seedUpgradePurchase,
  upgradeInput,
} from "../fixtures/upgradePurchase.fixture.ts";

type UpgradeInput = Extract<WebhookProcessingInput, { kind: "upgrade" }>;

const readOperation = Effect.fnUntraced(function* (db: Pick<JazzDb, "all">, operationId: string) {
  return (yield* db.all(app.synza_stripe_subscription.where({ id: operationId })))[0]!;
});

// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
function assertPreparedSourceUnchanged(
  before: Effect.Success<ReturnType<typeof readOperation>>,
  after: Effect.Success<ReturnType<typeof readOperation>>,
) {
  for (const field of [
    "preparedSourceOperationId",
    "preparedSourceItemId",
    "preparedSourcePriceId",
    "preparedSourceInvoiceId",
    "preparedSourcePeriodStartsAt",
    "preparedSourcePeriodEndsAt",
    "preparedSourceBillingCycleAnchorAt",
  ] as const) {
    assert.isNotNull(before[field], field);
    assert.deepStrictEqual(after[field], before[field], field);
  }
}

// Reuse the existing lost-response-checkpoint injection with real Jazz rollback.
const interruptedUpgrade = Effect.fnUntraced(function* (
  correlation: "event" | "metadata" = "event",
) {
  const db = yield* openWebhookStore();
  const seed = yield* seedUpgradePurchase(db);
  const transport = makeUpgradeTransport(seed);
  if (correlation === "metadata") transport.invoiceMetadataMode = "target";
  const options = {
    db,
    tables: app,
    apiKey: "unused-local-key",
    approvedReturnOrigins: ["https://example.test"],
    stripeConfig: { httpClient: transport.httpClient },
  };
  let injected = false;
  const failing: JazzDb = {
    ...db,
    serializableTransaction: (body) =>
      db.serializableTransaction((tx) =>
        body({
          ...tx,
          update: Effect.fnUntraced(function* (table, id, data, writeOptions) {
            yield* tx.update(table, id, data, writeOptions);
            if (id !== seed.operationId || injected) return;
            const operation = yield* readOperation(tx, id);
            if (
              operation.retainedRequests?.some(
                (request) => request.observedResourceId === transport.invoice.id,
              )
            ) {
              injected = true;
              return yield* new JazzError({
                operation: "update",
                cause: "Lost causal invoice checkpoint.",
              });
            }
          }),
        }),
      ),
  };
  yield* Effect.flip(
    subscribe(
      { ...options, db: failing },
      {
        customerId: seed.customerId,
        planId: "higher",
        requestKey: seed.requestKey,
        successUrl: "https://example.test/success",
        cancelUrl: "https://example.test/cancel",
      },
    ),
  );
  assert.isTrue(injected);
  const operation = yield* readOperation(db, seed.operationId);
  const request = operation.retainedRequests!.find(
    (value) => value.parameters?.payment_behavior === "pending_if_incomplete",
  )!;
  assert.isUndefined(request.observedResourceId);
  assert.isDefined(request.senderFinishedAt);
  const input = upgradeInput(seed, transport);
  const original: UpgradeInput = {
    ...input,
    requestKey: correlation === "metadata" ? null : request.requestId,
    type: "invoice.created",
  };
  const receipt = yield* receiveWebhookEvent(options, original);
  const claim = (yield* claimWebhookEvent(options, receipt))!;
  assert.isNotNull(claim);
  return { db, seed, transport, options, request, original, claim };
});

function assertAccessUnchanged(
  before: Effect.Success<ReturnType<typeof billingState>>,
  after: Effect.Success<ReturnType<typeof billingState>>,
) {
  assert.deepStrictEqual(after.subscriptions, before.subscriptions);
  assert.deepStrictEqual(after.entitlements, before.entitlements);
  assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
  // @lat: [[stripeSchema#Stripe tables#Invoice summary]]
  // Pending invoices can be observed without granting access. Existing source
  // evidence and its accepted attribution remain unchanged.
  for (const invoice of before.stripeInvoices) assert.deepInclude(after.stripeInvoices, invoice);
}

// @lat: [[stripe#Subscription operations]]
// @lat: [[stripeExecution#Processing and recovery decisions]]
// Real Jazz and Stripe SDK HTTP doubles; no live provider or signature checks.
describe("pending upgrade invoice correlation", () => {
  it.effect(
    "binds the original invoice from verified target metadata without an event request key",
    () =>
      Effect.gen(function* () {
        const { db, seed, transport, options, request, claim, original } =
          yield* interruptedUpgrade("metadata");
        assert.isNull(original.requestKey);
        assert.isUndefined(request.observedResourceId);
        assert.strictEqual(original.metadataRequestId, request.requestId);
        transport.pay();
        transport.apply();
        const mutations = transport.mutations.length;
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), {
          changed: true,
        });
        const operation = yield* readOperation(db, seed.operationId);
        assert.strictEqual(operation.outcome, "accepted");
        const retained = operation.retainedRequests!.find(
          (value) => value.requestId === request.requestId,
        )!;
        assert.strictEqual(retained.observedResourceId, transport.invoice.id);
        assert.deepStrictEqual(retained.parameters, request.parameters);
        assert.strictEqual(retained.senderFinishedAt, request.senderFinishedAt);
        assert.strictEqual(transport.mutations.length, mutations);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  // @lat: [[stripeExecution#Completion and recovery]]
  it.effect.each([
    "route",
    "accountId",
    "livemode",
    "request metadata",
    "missing preparedSource",
    "invalid parameters",
    "excess parameters",
    "legacy anchor",
    "excess anchor fields",
  ] as const)("rejects frozen upgrade corruption: %s", (corruption) =>
    Effect.gen(function* () {
      const { db, seed, transport, options, claim } = yield* interruptedUpgrade();
      const operation = yield* readOperation(db, seed.operationId);
      yield* billingTransaction(db, (tx) =>
        tx.update(app.synza_stripe_subscription, seed.operationId, {
          ...(corruption === "missing preparedSource"
            ? {
                preparedSourceOperationId: null,
                preparedSourceItemId: null,
                preparedSourcePriceId: null,
                preparedSourceInvoiceId: null,
                preparedSourcePeriodStartsAt: null,
                preparedSourcePeriodEndsAt: null,
                preparedSourceBillingCycleAnchorAt: null,
              }
            : {}),
          retainedRequests: operation.retainedRequests!.map((request) => {
            if (request.parameters?.payment_behavior !== "pending_if_incomplete") return request;
            const corrupted = { ...request };
            switch (corruption) {
              case "route":
                corrupted.route = "/v1/subscriptions/sub_unrelated";
                break;
              case "accountId":
                corrupted.accountId = "acct_unrelated";
                break;
              case "livemode":
                corrupted.livemode = !request.livemode;
                break;
              case "missing preparedSource":
                break;
              case "invalid parameters":
                corrupted.parameters = {
                  ...request.parameters,
                  payment_behavior: "allow_incomplete",
                };
                break;
              case "excess parameters":
                corrupted.parameters = { ...request.parameters, unexpected: true };
                break;
              case "legacy anchor":
                corrupted.parameters = { ...request.parameters, billing_cycle_anchor: "unchanged" };
                break;
              case "excess anchor fields":
                corrupted.parameters = {
                  ...request.parameters,
                  billing_cycle_anchor: { type: "unchanged", unexpected: true },
                };
                break;
              case "request metadata":
                corrupted.parameters = {
                  ...request.parameters,
                  metadata: {
                    ...(request.parameters!.metadata as Record<string, string>),
                    synza_request_id: "unrelated-metadata",
                  },
                };
            }
            return corrupted;
          }),
        }),
      );
      const before = yield* billingState(db);
      const mutations = transport.mutations.length;
      let notifications = 0;
      const error = yield* Effect.flip(
        consumeUpgradeNotification(
          {
            ...options,
            on: {
              "customer.updated": () => {
                notifications++;
              },
            },
          },
          claim,
        ),
      );
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.strictEqual(error.message, "The original upgrade notification cannot be established.");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(transport.mutations.length, mutations);
      assert.strictEqual(notifications, 0);
    }),
  );

  // @lat: [[setup#Integration configuration and lifecycle#Synza lifecycle]]
  it.effect("stops invoice-line pagination after upgrade notification interruption", () =>
    Effect.gen(function* () {
      const { db, transport, options, claim } = yield* interruptedUpgrade();
      transport.pay();
      transport.apply();
      const linesPath = `/v1/invoices/${transport.invoice.id}/lines`;
      let markEntered!: () => void;
      let releaseResponse!: () => void;
      let markConsumed!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      const release = new Promise<void>((resolve) => {
        releaseResponse = resolve;
      });
      const consumed = new Promise<void>((resolve) => {
        markConsumed = resolve;
      });
      const httpClient: typeof transport.httpClient = {
        ...transport.httpClient,
        makeRequest: async (...args) => {
          const response = await transport.httpClient.makeRequest(...args);
          const url = new URL(args[2], "https://stripe.invalid");
          if (url.pathname !== linesPath || url.searchParams.has("starting_after")) return response;
          const body = { ...(await response.toJSON()), has_more: true };
          assert.isAbove(body.data.length, 0);
          markEntered();
          await release;
          return {
            ...response,
            getRawResponse: () => body,
            toJSON: async () => {
              markConsumed();
              return body;
            },
          };
        },
      };
      const before = yield* billingState(db);
      const requestCount = transport.requests.length;
      let accepted = false;
      const processing = yield* consumeUpgradeNotification(
        {
          ...options,
          stripeConfig: { httpClient },
        },
        claim,
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            accepted = true;
          }),
        ),
        Effect.forkChild,
      );
      const exit = yield* Effect.gen(function* () {
        yield* Effect.promise(() => entered);
        const interrupted = yield* Fiber.interrupt(processing).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Effect.sync(() => releaseResponse());
        yield* Fiber.join(interrupted);
        return yield* Fiber.await(processing);
      }).pipe(Effect.ensuring(Effect.sync(() => releaseResponse())));
      yield* Effect.promise(() => consumed);
      // With no I/O or retry timers in this double, drain SDK continuations
      // after the held page is consumed before checking forbidden next-page work.
      yield* Effect.promise(() => setImmediate());
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      assert.isFalse(accepted);
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.isFalse(
        transport.requests.slice(requestCount).some((request) => {
          const url = new URL(request.path, "https://stripe.invalid");
          return url.pathname === linesPath && url.searchParams.has("starting_after");
        }),
      );
    }),
  );

  it.effect(
    "binds the original early event before payment, then accepts an unrelated payment request",
    () =>
      Effect.gen(function* () {
        const { db, seed, transport, options, request, claim } = yield* interruptedUpgrade();
        const before = yield* billingState(db);
        const prepared = before.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        const mutations = transport.mutations.length;
        let notifications = 0;
        const observedOptions = {
          ...options,
          on: {
            "customer.updated": () => {
              notifications++;
            },
          },
        };
        assert.notStrictEqual(
          transport.invoice.parent.subscription_details.metadata.synza_request_id,
          request.requestId,
        );
        assert.deepStrictEqual(yield* consumeUpgradeNotification(observedOptions, claim), {
          changed: false,
        });
        assert.strictEqual(notifications, 0);
        const pending = yield* billingState(db);
        assertAccessUnchanged(before, pending);
        const observed = pending.stripeInvoices.find(
          (invoice) => invoice.invoiceId === transport.invoice.id,
        )!;
        assert.strictEqual(observed.status, "open");
        const operation = yield* readOperation(db, seed.operationId);
        assert.strictEqual(operation.outcome, "unresolved");
        assert.isNull(operation.resultAssignmentId);
        const bound = operation.retainedRequests!.find(
          (value) => value.parameters?.payment_behavior === "pending_if_incomplete",
        )!;
        assert.strictEqual(bound.observedResourceId, transport.invoice.id);
        assert.strictEqual(bound.requestId, request.requestId);
        assert.strictEqual(transport.upgrades[0]!.idempotencyKey, request.requestId);
        assert.deepStrictEqual(bound.parameters, request.parameters);
        assertPreparedSourceUnchanged(prepared, operation);
        assert.strictEqual(bound.senderFinishedAt, request.senderFinishedAt);
        const receipt = pending.webhookEvents.find((row) => row.id === claim.eventRowId)!;
        assert.strictEqual(receipt.status, "processed");
        assert.isNotNull(receipt.processedAt);
        const continuation = yield* subscribe(observedOptions, {
          customerId: seed.customerId,
          planId: "higher",
          requestKey: seed.requestKey,
          successUrl: "https://example.test/success",
          cancelUrl: "https://example.test/cancel",
        });
        assert.strictEqual(continuation.status, "interaction_required");
        assert.strictEqual(continuation.invoice?.providerInvoiceId, transport.invoice.id);
        assert.deepStrictEqual(yield* billingState(db), pending);
        assert.strictEqual(notifications, 0);

        transport.pay();
        transport.apply();
        const paid = { ...upgradeInput(seed, transport), requestKey: "unrelated-payment-request" };
        const paidReceipt = yield* receiveWebhookEvent(options, paid);
        const paidClaim = (yield* claimWebhookEvent(options, paidReceipt))!;
        assert.deepStrictEqual(yield* consumeUpgradeNotification(observedOptions, paidClaim), {
          changed: true,
        });
        assert.strictEqual(notifications, 1);
        const accepted = yield* billingState(db);
        const acceptedOperation = yield* readOperation(db, seed.operationId);
        assert.strictEqual(acceptedOperation.outcome, "accepted");
        assertPreparedSourceUnchanged(prepared, acceptedOperation);
        assert.strictEqual(
          accepted.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.phase,
          "ended",
        );
        assert.isTrue(
          accepted.subscriptions.some((row) => row.planVersionId === seed.targetVersionId),
        );
        assert.deepStrictEqual(accepted.reportReceipts, before.reportReceipts);
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), {
          changed: false,
        });
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, paidClaim), {
          changed: false,
        });
        assert.deepStrictEqual(yield* billingState(db), accepted);
        assert.strictEqual(transport.mutations.length, mutations);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  it.effect(
    "rolls back the checkpoint with failed receipt completion and retries the same claim",
    () =>
      Effect.gen(function* () {
        const { db, seed, transport, options, request, claim } = yield* interruptedUpgrade();
        const before = yield* billingState(db);
        const prepared = before.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        let injected = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, writeOptions) {
                  yield* tx.update(table, id, data, writeOptions);
                  if (id !== claim.eventRowId || injected) return;
                  const rows = yield* tx.all(app.synza_stripe_webhook_event.where({ id }));
                  if (rows[0]!.status === "processed") {
                    const operation = yield* readOperation(tx, seed.operationId);
                    assertPreparedSourceUnchanged(prepared, operation);
                    assert.strictEqual(
                      operation.retainedRequests!.find(
                        (value) => value.parameters?.payment_behavior === "pending_if_incomplete",
                      )!.observedResourceId,
                      transport.invoice.id,
                    );
                    injected = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: "Receipt completion rejected after invoice binding.",
                    });
                  }
                }),
              }),
            ),
        };
        yield* Effect.flip(consumeUpgradeNotification({ ...options, db: failing }, claim));
        assert.isTrue(injected);
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), {
          changed: false,
        });
        const after = yield* billingState(db);
        assertAccessUnchanged(before, after);
        const operation = yield* readOperation(db, seed.operationId);
        assert.strictEqual(operation.outcome, "unresolved");
        const bound = operation.retainedRequests!.find(
          (value) => value.parameters?.payment_behavior === "pending_if_incomplete",
        )!;
        assert.strictEqual(bound.observedResourceId, transport.invoice.id);
        assert.strictEqual(bound.requestId, request.requestId);
        assert.strictEqual(transport.upgrades[0]!.idempotencyKey, request.requestId);
        assert.deepStrictEqual(bound.parameters, request.parameters);
        assertPreparedSourceUnchanged(prepared, operation);
        assert.strictEqual(bound.senderFinishedAt, request.senderFinishedAt);
        const previous = before.webhookEvents.find((row) => row.id === claim.eventRowId)!;
        const completed = after.webhookEvents.find((row) => row.id === claim.eventRowId)!;
        assert.strictEqual(completed.status, "processed");
        assert.strictEqual(completed.attemptCount, previous.attemptCount);
        assert.deepStrictEqual(completed.receivedAt, previous.receivedAt);
        assert.strictEqual(completed.eventId, previous.eventId);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  it.effect("does not invent sender completion when the pending invoice is bound", () =>
    Effect.gen(function* () {
      const { db, seed, transport, options, claim } = yield* interruptedUpgrade();
      const operation = yield* readOperation(db, seed.operationId);
      const retainedRequests = operation.retainedRequests!.map((request) => {
        const retained = { ...request };
        if (retained.parameters?.payment_behavior === "pending_if_incomplete")
          delete retained.senderFinishedAt;
        return retained;
      });
      yield* billingTransaction(db, (tx) =>
        tx.update(app.synza_stripe_subscription, seed.operationId, { retainedRequests }),
      );
      const before = yield* billingState(db);
      assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), { changed: false });
      const bound = yield* readOperation(db, seed.operationId);
      assert.strictEqual(bound.outcome, "unresolved");
      const request = bound.retainedRequests!.find(
        (value) => value.parameters?.payment_behavior === "pending_if_incomplete",
      )!;
      assert.strictEqual(request.observedResourceId, transport.invoice.id);
      assert.isUndefined(request.senderFinishedAt);
      assertAccessUnchanged(before, yield* billingState(db));
      assert.lengthOf(transport.upgrades, 1);
    }),
  );

  it.effect(
    "rejects changed ownership, input, or retained request during pending verification",
    () =>
      Effect.gen(function* () {
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
        for (const changed of ["claim", "input", "request"] as const) {
          const { db, seed, transport, options, claim } = yield* interruptedUpgrade();
          let changedState: Effect.Success<ReturnType<typeof billingState>> | undefined;
          transport.beforeInvoiceRead = async () => {
            transport.beforeInvoiceRead = undefined;
            await runPromise(
              billingTransaction(db, (tx) =>
                Effect.gen(function* () {
                  if (changed === "claim") {
                    yield* tx.update(app.synza_stripe_webhook_event, claim.eventRowId, {
                      claimId: crypto.randomUUID(),
                    });
                  } else if (changed === "input") {
                    yield* tx.update(app.synza_stripe_webhook_event, claim.eventRowId, {
                      requestKey: "changed-original-request",
                    });
                  } else {
                    const operation = yield* readOperation(tx, seed.operationId);
                    yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
                      retainedRequests: operation.retainedRequests!.map((request) =>
                        request.parameters?.payment_behavior === "pending_if_incomplete"
                          ? { ...request, requestId: crypto.randomUUID() }
                          : request,
                      ),
                    });
                  }
                }),
              ),
            );
            changedState = await runPromise(billingState(db));
          };
          yield* Effect.flip(consumeUpgradeNotification(options, claim));
          assert.isDefined(changedState);
          assert.deepStrictEqual(yield* billingState(db), changedState);
          const operation = yield* readOperation(db, seed.operationId);
          assert.strictEqual(operation.outcome, "unresolved");
          assert.isUndefined(
            operation.retainedRequests!.find(
              (value) => value.parameters?.payment_behavior === "pending_if_incomplete",
            )!.observedResourceId,
          );
          assert.lengthOf(transport.upgrades, 1);
        }
      }),
  );

  it.effect("rejects a conflicting invoice checkpoint without completing the pending receipt", () =>
    Effect.gen(function* () {
      const { db, seed, transport, options, claim } = yield* interruptedUpgrade();
      const operation = yield* readOperation(db, seed.operationId);
      yield* billingTransaction(db, (tx) =>
        tx.update(app.synza_stripe_subscription, seed.operationId, {
          retainedRequests: operation.retainedRequests!.map((request) =>
            request.parameters?.payment_behavior === "pending_if_incomplete"
              ? { ...request, observedResourceId: "in_conflicting_upgrade" }
              : request,
          ),
        }),
      );
      const before = yield* billingState(db);
      const error = yield* Effect.flip(consumeUpgradeNotification(options, claim));
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.lengthOf(transport.upgrades, 1);
    }),
  );
});
