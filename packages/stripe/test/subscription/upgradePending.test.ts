import { setImmediate } from "node:timers/promises";

import { assert, describe, it } from "@effect/vitest";
import { Cause, Effect, Exit, Fiber } from "effect";
import { JazzError, type JazzDb } from "jazz-tools/effect";

import { billingTransaction } from "synza/effect";

import { consumeUpgradeNotification } from "#subscription/consumeUpgradeNotification.ts";
import { readPurchaseRequest } from "#subscription/paidTransition.storage.ts";
import { readPurchaseOperations } from "#subscription/purchase.storage.ts";
import { subscribe } from "#subscription/subscribe.command.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import type { WebhookProcessingInput } from "#webhook/processing.schema.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import {
  billingState,
  openWebhookStore,
  updateStripePurchase,
} from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  makeUpgradeTransport,
  seedUpgradePurchase,
  upgradeInput,
} from "../fixtures/upgradePurchase.fixture.ts";

type UpgradeInput = Extract<WebhookProcessingInput, { kind: "upgrade" }>;

const readOperation = Effect.fnUntraced(function* (
  db: Pick<JazzDb, "all" | "serializableTransaction">,
  operationId: string,
) {
  return yield* db.serializableTransaction((tx) =>
    Effect.gen(function* () {
      const [operation] = yield* readPurchaseOperations(tx, app, { id: operationId });
      assert.isDefined(operation);
      const action = yield* readPurchaseRequest(tx, app, operation!);
      return { ...operation!, action };
    }),
  );
});

// @lat: [[stripeSchema#Stripe tables#Subscription linkage]]
function assertPreparedSourceUnchanged(
  before: Pick<
    Effect.Success<ReturnType<typeof readOperation>>,
    | "preparedSourceInvoiceId"
    | "preparedSourcePeriodStartsAt"
    | "preparedSourcePeriodEndsAt"
    | "preparedSourceBillingCycleAnchorAt"
  >,
  after: typeof before,
) {
  for (const field of [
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
            const [operation] = yield* tx.all(
              app.synza_stripe_subscription.where({ purchaseId: seed.operationId }),
            );
            if (id !== operation?.id || injected) return;
            if (operation?.upgradeInvoiceId === transport.invoice.id) {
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
  const request = operation.action!;
  assert.isUndefined(request.observedResourceId);
  assert.isNotNull(request.senderRevision);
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
  // @lat: [[stripeExecution#Completion and recovery]]
  it.effect(
    "accepts a paid upgrade before its sender stops, then retires the original action",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        transport.acceptImmediately = true;
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          approvedReturnOrigins: ["https://example.test"],
          stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
        };
        const input = {
          customerId: seed.customerId,
          planId: "higher",
          requestKey: seed.requestKey,
          successUrl: "https://example.test/success",
          cancelUrl: "https://example.test/cancel",
        };
        const snapshots: Array<Effect.Success<ReturnType<typeof readOperation>>> = [];
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        transport.afterUpgrade = () =>
          run(
            Effect.gen(function* () {
              const original = yield* readOperation(db, seed.operationId);
              snapshots.push(original);
              const receipt = yield* receiveWebhookEvent(options, {
                ...upgradeInput(seed, transport),
                requestKey: original.pendingRequestId,
              });
              const claim = (yield* claimWebhookEvent(options, receipt))!;
              yield* consumeUpgradeNotification(options, claim);
              snapshots.push(yield* readOperation(db, seed.operationId));
            }),
          );
        const result = yield* Effect.result(subscribe(options, input));
        assert.lengthOf(snapshots, 2);
        const [original, accepted] = snapshots;
        assert.strictEqual(accepted!.outcome, "accepted");
        assert.strictEqual(accepted!.pendingRequestId, original!.pendingRequestId);
        assert.isNull(accepted!.pendingSenderRevision);
        assert.strictEqual(accepted!.upgradeRequestId, original!.pendingRequestId);
        assert.strictEqual(accepted!.upgradeInvoiceId, transport.invoice.id);
        assert.deepStrictEqual(accepted!.action!.parameters, original!.action!.parameters);
        assert.strictEqual(result._tag, "Success");
        if (result._tag === "Success") assert.strictEqual(result.success.status, "accepted");
        const stopped = yield* readOperation(db, seed.operationId);
        assert.strictEqual(stopped.outcome, "accepted");
        assert.isNull(stopped.pendingRequestId);
        assert.isNull(stopped.pendingKind);
        for (const key of [
          "pendingRequestId",
          "pendingFirstAttemptAt",
          "pendingSenderRevision",
          "pendingKind",
          "pendingSuccessUrl",
          "pendingCancelUrl",
          "pendingTargetId",
          "pendingProrationSecond",
          "pendingSourcePhase",
        ] as const)
          assert.isNull(stopped[key], key);
        assert.lengthOf(transport.upgrades, 1);
        const acceptedState = yield* billingState(db);
        assert.strictEqual((yield* subscribe(options, input)).status, "accepted");
        assert.deepStrictEqual(yield* billingState(db), acceptedState);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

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
        assert.isNull(operation.pendingRequestId);
        assert.strictEqual(operation.upgradeInvoiceId, transport.invoice.id);
        assert.strictEqual(operation.upgradeRequestId, request.requestId);
        assert.strictEqual(operation.accountId, request.accountId);
        assert.strictEqual(operation.livemode, request.livemode);
        assert.strictEqual(transport.mutations.length, mutations);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  // @lat: [[stripeExecution#Completion and recovery]]
  it.effect.each([
    "kind",
    "accountId",
    "livemode",
    "missing preparedSource",
    "missing target Price",
    "proration",
  ] as const)("rejects native upgrade corruption: %s", (corruption) =>
    Effect.gen(function* () {
      const { db, seed, transport, options, claim } = yield* interruptedUpgrade();
      const operation = yield* readOperation(db, seed.operationId);
      yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          if (corruption === "missing target Price") {
            const [mapping] = yield* tx.all(
              app.synza_stripe_product.where({ planVersionId: seed.targetVersionId }),
            );
            yield* tx.update(app.synza_stripe_product, mapping!.id, { stripePriceId: null });
          }
          if (corruption === "accountId" || corruption === "livemode") {
            const [association] = yield* tx.all(
              app.synza_stripe_customer.where({ customerId: seed.customerRowId }),
            );
            yield* tx.update(
              app.synza_stripe_customer,
              association!.id,
              corruption === "accountId"
                ? { accountId: "acct_unrelated" }
                : { livemode: !operation.livemode },
            );
          }
          yield* updateStripePurchase(tx, seed.operationId, {
            ...(corruption === "missing preparedSource"
              ? {
                  preparedSourceInvoiceId: null,
                  preparedSourcePeriodStartsAt: null,
                  preparedSourcePeriodEndsAt: null,
                  preparedSourceBillingCycleAnchorAt: null,
                }
              : {}),
            ...(corruption === "kind" ? { pendingKind: null } : {}),
            ...(corruption === "proration"
              ? {
                  pendingKind: "upgrade" as const,
                  pendingProrationSecond: operation.preparedSourcePeriodEndsAt!.getTime() / 1000,
                }
              : {}),
          });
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
        const bound = operation.action!;
        assert.strictEqual(bound.observedResourceId, transport.invoice.id);
        assert.strictEqual(bound.requestId, request.requestId);
        assert.strictEqual(transport.upgrades[0]!.idempotencyKey, request.requestId);
        assert.deepStrictEqual(bound.parameters, request.parameters);
        assertPreparedSourceUnchanged(prepared, operation);
        assert.deepStrictEqual(bound.senderRevision, request.senderRevision);
        const receipt = pending.webhookEvents.find((row) => row.id === claim.eventRowId)!;
        assert.strictEqual(receipt.status, "processed");
        assert.strictEqual(receipt.status, "processed");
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
                    const [operation] = yield* tx.all(
                      app.synza_stripe_subscription.where({ purchaseId: seed.operationId }),
                    );
                    assert.isDefined(operation);
                    assertPreparedSourceUnchanged(prepared, operation!);
                    assert.strictEqual(operation!.upgradeInvoiceId, transport.invoice.id);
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
        const bound = operation.action!;
        assert.strictEqual(bound.observedResourceId, transport.invoice.id);
        assert.strictEqual(bound.requestId, request.requestId);
        assert.strictEqual(transport.upgrades[0]!.idempotencyKey, request.requestId);
        assert.deepStrictEqual(bound.parameters, request.parameters);
        assertPreparedSourceUnchanged(prepared, operation);
        assert.deepStrictEqual(bound.senderRevision, request.senderRevision);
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
      yield* billingTransaction(db, (tx) =>
        updateStripePurchase(tx, seed.operationId, {
          pendingSenderRevision: null,
        }),
      );
      const before = yield* billingState(db);
      assert.deepStrictEqual(yield* consumeUpgradeNotification(options, claim), { changed: false });
      const bound = yield* readOperation(db, seed.operationId);
      assert.strictEqual(bound.outcome, "unresolved");
      const request = bound.action!;
      assert.strictEqual(request.observedResourceId, transport.invoice.id);
      assert.isNull(request.senderRevision);
      assertAccessUnchanged(before, yield* billingState(db));
      assert.lengthOf(transport.upgrades, 1);
    }),
  );

  it.effect.each(["claim", "input", "request"] as const)(
    "rejects changed %s during pending verification",
    (changed) =>
      Effect.gen(function* () {
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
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
                  const [receipt] = yield* tx.all(
                    app.synza_stripe_webhook_event.where({ id: claim.eventRowId }),
                  );
                  if (receipt!.workKind !== "upgrade")
                    throw new Error("Expected upgrade recovery work.");
                  yield* tx.update(app.synza_stripe_webhook_event, claim.eventRowId, {
                    requestKey: "changed-original-request",
                  });
                } else {
                  yield* updateStripePurchase(tx, seed.operationId, {
                    pendingRequestId: crypto.randomUUID(),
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
        assert.isUndefined(operation.action!.observedResourceId);
        assert.lengthOf(transport.upgrades, 1);
      }),
  );

  it.effect("rejects a conflicting invoice checkpoint without completing the pending receipt", () =>
    Effect.gen(function* () {
      const { db, seed, transport, options, claim } = yield* interruptedUpgrade();
      yield* billingTransaction(db, (tx) =>
        updateStripePurchase(tx, seed.operationId, {
          upgradeInvoiceId: "in_conflicting_upgrade",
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
