import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import { plan, SynzaError } from "synza";
import {
  acceptReadyVersions,
  check,
  retainCatalogVersions,
  terminateAssignment,
} from "synza/effect";
import { RetainedRequestsReadSchema } from "../../src/jazz/stripe.payloads.ts";
import { consumeSubscriptionUpdate } from "../../src/webhook/consumeSubscriptionUpdate.ts";
import { receiveWebhookEvent } from "../../src/webhook/receiveWebhookEvent.ts";
import {
  claimWebhookEvent,
  webhookClaimLeaseMilliseconds,
} from "../../src/webhook/webhookAttempts.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  boundary,
  makeScheduledFreeTransport,
  scheduledAt,
  seedScheduledFree,
  sourceStartsAt,
} from "../fixtures/scheduledFree.fixture.ts";
import { billingState, openWebhookStore } from "../fixtures/webhook.fixture.ts";

const admit = Effect.fnUntraced(function* (
  db: JazzDb,
  input: Parameters<typeof receiveWebhookEvent>[1],
) {
  const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
  const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
  assert.isNotNull(claim);
  return claim!;
});

// @lat: [[subscriptions#Scheduled activation]]
// @lat: [[storage#Jazz transaction acceptance]]
// Native Jazz memory, seeded accepted paid evidence, and a Stripe HTTP double.
// This suite does not prove payment verification, signatures, or processor recovery.
describe("Scheduled Free notification acceptance", () => {
  it.effect("rejects a paid scheduled target before provider reads", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const versions = yield* retainCatalogVersions(db, app, {
        taxTreatment: "exclusive",
        plans: [
          plan({
            id: "lowerpaid",
            group: "main",
            price: { amount: 10, interval: "month" },
            includes: [],
          }),
        ],
      });
      const version = versions[0]!;
      // A complete paid-target fixture, not a missing-mapping rejection. This
      // notification variant must not expose the paid reconciliation branch.
      yield* db.serializableTransaction((tx) =>
        Effect.gen(function* () {
          yield* tx.insert(app.synza_stripe_product, {
            planId: version.planId,
            planVersionId: version.id,
            stripeProductId: "prod_lower",
            stripePriceId: "price_lower",
            publicationScope: "acct_local:false",
            mappingVerifiedAt: new Date(scheduledAt),
            recordedAt: new Date(scheduledAt),
            updatedAt: new Date(scheduledAt),
          });
          yield* tx.update(app.synza_subscriptions, seed.targetAssignmentId, {
            planVersionId: version.id,
          });
          yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
            planVersionId: version.id,
            capturedIntent: {
              planId: version.planId,
              successUrl: "https://example.test/success",
              cancelUrl: "https://example.test/cancel",
            },
          });
        }),
      );
      yield* acceptReadyVersions(db, app, versions, () => Effect.void);
      const transport = makeScheduledFreeTransport(seed);
      const claim = yield* admit(db, {
        ...seed.input,
        webhookIdentities: { ...seed.input.webhookIdentities, planVersionId: version.id },
      });
      const before = yield* billingState(db);
      const error = yield* Effect.flip(
        consumeSubscriptionUpdate(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient },
          },
          claim,
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.lengthOf(transport.requests, 0);
    }),
  );

  it.effect.each(["disabled", "retired"] as const)("does not activate a $0 target", (state) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const transport = makeScheduledFreeTransport(seed);
      yield* db.serializableTransaction((tx) =>
        state === "disabled"
          ? tx.update(app.synza_customers, seed.customerRowId, { removalId: crypto.randomUUID() })
          : tx.update(app.synza_subscriptions, seed.targetAssignmentId, {
              phase: "ended",
              endedAt: new Date(scheduledAt),
            }),
      );
      const claim = yield* admit(db, seed.input);
      const before = yield* billingState(db);
      const error = yield* Effect.flip(
        consumeSubscriptionUpdate(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient },
          },
          claim,
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.lengthOf(transport.requests, 0);
    }),
  );

  it.effect("requires current provider metadata to match the original cancellation request", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const transport = makeScheduledFreeTransport(seed);
      transport.subscription.metadata.synza_request_id = crypto.randomUUID();
      const claim = yield* admit(db, seed.input);
      const before = yield* billingState(db);
      const error = yield* Effect.flip(
        consumeSubscriptionUpdate(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient },
          },
          claim,
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(transport.mutations, 0);
    }),
  );

  it.effect("checks original destination identity before accepted replay", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const transport = makeScheduledFreeTransport(seed);
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
      };
      const first = yield* admit(db, seed.input);
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, first), { changed: true });
      const claim = yield* admit(db, {
        ...seed.input,
        webhookIdentities: {
          ...seed.input.webhookIdentities,
          eventId: "evt_wrong_replay",
          accountId: "acct_wrong",
        },
      });
      const before = yield* billingState(db);
      const reads = transport.requests.length;
      const error = yield* Effect.flip(consumeSubscriptionUpdate(options, claim));
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(transport.requests.length, reads);
    }),
  );

  it.effect.each([
    { label: "early", now: scheduledAt + 1_000, eventType: "customer.subscription.updated" },
    { label: "at the boundary", now: boundary, eventType: "customer.subscription.deleted" },
    { label: "late", now: boundary + 2 * 86_400_000, eventType: "customer.subscription.deleted" },
  ] as const)(
    "accepts $label without backdating access or repeating replacement",
    ({ now, eventType }) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledFree(db);
        const transport = makeScheduledFreeTransport(seed);
        if (eventType === "customer.subscription.deleted") {
          transport.subscription.status = "canceled";
          transport.subscription.ended_at = boundary / 1_000;
        }
        yield* TestClock.setTime(now);
        const input = {
          ...seed.input,
          webhookIdentities: { ...seed.input.webhookIdentities, type: eventType },
        };
        const claim = yield* admit(db, input);
        const before = yield* billingState(db);
        let callbacks = 0;
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
          on: {
            "customer.updated": () => {
              callbacks++;
            },
          },
        };
        assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, claim), { changed: true });
        assert.strictEqual(callbacks, 1);
        const accepted = yield* billingState(db);
        const target = accepted.subscriptions.find((row) => row.id === seed.targetAssignmentId)!;
        const source = accepted.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
        const effectiveAt = Math.max(boundary, now);
        assert.strictEqual(target.phase, "assigned");
        assert.deepStrictEqual(target.effectiveAt, new Date(effectiveAt));
        assert.deepStrictEqual(target.activationAcceptedAt, new Date(now));
        assert.deepStrictEqual(target.acceptedCoverage, [
          { startsAt: new Date(effectiveAt).toISOString(), endsAt: null },
        ]);
        assert.deepStrictEqual(source.endedAt, new Date(effectiveAt));
        assert.strictEqual(
          accepted.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "accepted",
        );
        const event = accepted.webhookEvents.find((row) => row.id === claim.eventRowId)!;
        assert.strictEqual(event.status, "processed");
        assert.deepStrictEqual(event.processedAt, new Date(now));
        assert.isNull(event.claimId);
        assert.deepStrictEqual(accepted.reportReceipts, before.reportReceipts);
        const reads = transport.requests.length;
        assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, claim), {
          changed: false,
        });
        assert.deepStrictEqual(yield* billingState(db), accepted);
        const another = yield* admit(db, {
          ...input,
          webhookIdentities: { ...input.webhookIdentities, eventId: "evt_free_replay" },
        });
        assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, another), {
          changed: false,
        });
        const replayed = yield* billingState(db);
        assert.deepStrictEqual(replayed, { ...accepted, webhookEvents: replayed.webhookEvents });
        assert.strictEqual(transport.requests.length, reads);
        assert.strictEqual(callbacks, 1);

        if (now < boundary) {
          const futureEntitlements = accepted.entitlements.filter(
            (row) => row.subscriptionId === seed.targetAssignmentId,
          );
          assert.lengthOf(futureEntitlements, 2);
          for (const row of futureEntitlements) {
            assert.isNull(row.limit);
            assert.isNull(row.anchorAt);
            assert.isNull(row.periodId);
            assert.isNull(row.baseConsumed);
            assert.deepStrictEqual(row.accountingEvents, []);
          }
          assert.deepStrictEqual(
            yield* check(db, app, { customerId: seed.customerId, featureId: "fresh", required: 1 }),
            { allowed: true, balance: { remaining: 7n } },
          );
          yield* TestClock.setTime(boundary);
        }
        assert.deepStrictEqual(
          yield* check(db, app, { customerId: seed.customerId, featureId: "fresh", required: 1 }),
          { allowed: true, balance: { remaining: 5n } },
        );
        assert.deepStrictEqual(
          yield* check(db, app, {
            customerId: seed.customerId,
            featureId: "continued",
            required: 1,
          }),
          { allowed: true, balance: { remaining: 5n } },
        );
        const maintained = yield* billingState(db);
        const targetEntitlements = maintained.entitlements.filter(
          (row) => row.subscriptionId === seed.targetAssignmentId,
        );
        assert.lengthOf(targetEntitlements, 2);
        const featureIds = new Map(maintained.features.map((row) => [row.id, row.featureId]));
        assert.deepStrictEqual(
          targetEntitlements.find((row) => featureIds.get(row.featureId) === "fresh")!.anchorAt,
          new Date(effectiveAt),
        );
        // @lat: [[allowances#Replacement policies]]
        // Continue crosses the inherited reset once; it does not adopt the
        // late Fresh anchor or carry consumption from the expired period.
        const continued = targetEntitlements.find(
          (row) => featureIds.get(row.featureId) === "continued",
        )!;
        const predecessor = before.entitlements.find(
          (row) =>
            row.subscriptionId === seed.sourceAssignmentId &&
            featureIds.get(row.featureId) === "continued",
        )!;
        assert.strictEqual(continued.predecessorEntitlementId, predecessor.id);
        assert.deepStrictEqual(continued.anchorAt, predecessor.anchorAt);
        assert.strictEqual(continued.periodOrdinal, 1n);
        assert.strictEqual(continued.baseConsumed, 0n);
        assert.deepStrictEqual(maintained.reportReceipts, before.reportReceipts);
        assert.strictEqual(
          transport.requests.filter((request) => request.method !== "GET").length,
          0,
        );
      }),
  );

  // @lat: [[stripe#Operation identity and correlation]]
  it.effect.each([
    { planVersionId: "00000000-0000-4000-8000-000000000099" },
    { stripeCustomerId: "cus_wrong" },
    { subscriptionId: "sub_wrong" },
    { accountId: "acct_wrong" },
    { livemode: true },
  ])("rejects conflicting snapshot identity before provider reads", (changed) =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const transport = makeScheduledFreeTransport(seed);
      const claim = yield* admit(db, {
        ...seed.input,
        webhookIdentities: { ...seed.input.webhookIdentities, ...changed },
      });
      const before = yield* billingState(db);
      const error = yield* Effect.flip(
        consumeSubscriptionUpdate(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient },
          },
          claim,
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.lengthOf(transport.requests, 0);
    }),
  );

  it.effect("rejects a wrong provider boundary without accepting billing or completion", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const transport = makeScheduledFreeTransport(seed);
      transport.item.current_period_end += 1;
      const claim = yield* admit(db, seed.input);
      const before = yield* billingState(db);
      let callbacks = 0;
      const error = yield* Effect.flip(
        consumeSubscriptionUpdate(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient },
            on: {
              "customer.updated": () => {
                callbacks++;
              },
            },
          },
          claim,
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(callbacks, 0);
      assert.strictEqual(transport.mutations, 0);
    }),
  );

  it.effect.each(["claim", "input", "kind", "request", "boundary"] as const)(
    "fences changed $0 while provider verification is in flight",
    (changed) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledFree(db);
        const transport = makeScheduledFreeTransport(seed);
        const claim = yield* admit(db, seed.input);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
        transport.beforeSubscriptionRead = () =>
          runWithServices(
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          );
        let callbacks = 0;
        const worker = yield* Effect.forkChild(
          Effect.flip(
            consumeSubscriptionUpdate(
              {
                db,
                tables: app,
                apiKey: "unused-local-key",
                stripeConfig: { httpClient: transport.httpClient },
                on: {
                  "customer.updated": () => {
                    callbacks++;
                  },
                },
              },
              claim,
            ),
          ),
        );
        yield* Deferred.await(entered);
        if (changed === "claim") {
          yield* TestClock.setTime(scheduledAt + webhookClaimLeaseMilliseconds);
          const replacement = yield* claimWebhookEvent({ db, tables: app }, claim);
          assert.isNotNull(replacement);
          assert.notStrictEqual(replacement!.claimId, claim.claimId);
        } else if (changed === "input") {
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_stripe_webhook_event, claim.eventRowId, {
              processingInput: {
                ...seed.input,
                webhookIdentities: {
                  ...seed.input.webhookIdentities,
                  subscriptionId: "sub_changed",
                },
              },
            }),
          );
        } else if (changed === "kind") {
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_stripe_webhook_event, claim.eventRowId, {
              processingInput: { ...seed.input, kind: "lifecycle" },
            }),
          );
        } else if (changed === "request") {
          yield* db.serializableTransaction((tx) =>
            Effect.gen(function* () {
              const rows = yield* tx.all(
                app.synza_stripe_subscription.where({ id: seed.operationId }),
              );
              const requests = yield* Schema.decodeUnknownEffect(RetainedRequestsReadSchema)(
                rows[0]!.retainedRequests,
              );
              yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
                retainedRequests: requests.map((request) => ({
                  ...request,
                  requestId: crypto.randomUUID(),
                  ownedEmptyMetadataKeys: request.ownedEmptyMetadataKeys
                    ? [...request.ownedEmptyMetadataKeys]
                    : undefined,
                })),
              });
            }),
          );
        } else {
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_subscriptions, seed.targetAssignmentId, {
              scheduledFor: new Date(boundary + 1_000),
            }),
          );
        }
        const before = yield* billingState(db);
        yield* Deferred.succeed(release, undefined);
        const error = yield* Fiber.join(worker);
        assert(error instanceof SynzaError);
        assert.include(["CONFLICT", "OUTCOME_UNKNOWN"], error.code);
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.strictEqual(callbacks, 0);
        assert.strictEqual(transport.mutations, 0);
      }),
  );

  it.effect(
    "replays accepted activation after resolved request pruning without provider reads",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledFree(db);
        const transport = makeScheduledFreeTransport(seed);
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        const first = yield* admit(db, seed.input);
        assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, first), { changed: true });
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_stripe_subscription, seed.operationId, { retainedRequests: null }),
        );
        const replay = yield* admit(db, {
          ...seed.input,
          webhookIdentities: { ...seed.input.webhookIdentities, eventId: "evt_pruned_replay" },
        });
        const before = yield* billingState(db);
        const reads = transport.requests.length;
        let callbacks = 0;
        assert.deepStrictEqual(
          yield* consumeSubscriptionUpdate(
            {
              ...options,
              on: {
                "customer.updated": () => {
                  callbacks++;
                },
              },
            },
            replay,
          ),
          { changed: false },
        );
        const after = yield* billingState(db);
        assert.deepStrictEqual(after, { ...before, webhookEvents: after.webhookEvents });
        assert(after.webhookEvents.every((row) => row.status === "processed"));
        assert.strictEqual(transport.requests.length, reads);
        assert.strictEqual(callbacks, 0);
      }),
  );

  // @lat: [[stripeExecution#Completion and recovery]]
  it.effect.each([
    { label: "null", retainedRequests: null },
    { label: "an empty list", retainedRequests: [] },
  ])(
    "completes an in-flight accepted replay after request pruning to $label",
    ({ retainedRequests }) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedScheduledFree(db);
        const pausedTransport = makeScheduledFreeTransport(seed);
        const completingTransport = makeScheduledFreeTransport(seed);
        const first = yield* admit(db, seed.input);
        const second = yield* admit(db, {
          ...seed.input,
          webhookIdentities: { ...seed.input.webhookIdentities, eventId: "evt_pruning_replay" },
        });
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
        pausedTransport.beforeSubscriptionRead = () =>
          runWithServices(
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          );
        let callbacks = 0;
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          on: {
            "customer.updated": () => {
              callbacks++;
            },
          },
        };
        const worker = yield* Effect.forkChild(
          consumeSubscriptionUpdate(
            { ...options, stripeConfig: { httpClient: pausedTransport.httpClient } },
            first,
          ),
        );
        yield* Deferred.await(entered);
        assert.deepStrictEqual(
          yield* consumeSubscriptionUpdate(
            { ...options, stripeConfig: { httpClient: completingTransport.httpClient } },
            second,
          ),
          { changed: true },
        );
        yield* db.serializableTransaction((tx) =>
          tx.update(app.synza_stripe_subscription, seed.operationId, { retainedRequests }),
        );
        const accepted = yield* billingState(db);
        yield* Deferred.succeed(release, undefined);
        assert.deepStrictEqual(yield* Fiber.join(worker), { changed: false });
        const replayed = yield* billingState(db);
        assert.deepStrictEqual(replayed, { ...accepted, webhookEvents: replayed.webhookEvents });
        assert.lengthOf(replayed.webhookEvents, 2);
        for (const event of replayed.webhookEvents) {
          assert.strictEqual(event.status, "processed");
          assert.isNotNull(event.processedAt);
          assert.isNull(event.claimId);
        }
        assert.strictEqual(callbacks, 1);
        assert.strictEqual(pausedTransport.mutations, 0);
        assert.strictEqual(completingTransport.mutations, 0);
      }),
  );

  it.effect("keeps version-1 lifecycle dispatch separate from scheduled activation", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const transport = makeScheduledFreeTransport(seed);
      const claim = yield* admit(db, {
        version: 1,
        kind: "lifecycle",
        webhookIdentities: seed.input.webhookIdentities,
      });
      const before = yield* billingState(db);
      const error = yield* Effect.flip(
        consumeSubscriptionUpdate(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient },
          },
          claim,
        ),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "CONFLICT");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.lengthOf(transport.requests, 0);
    }),
  );

  // @lat: [[stripeNotifications#Notifications and reconciliation]]
  it.effect("accepts version-1 lifecycle observations without activating the scheduled target", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const transport = makeScheduledFreeTransport({
        ...seed,
        operationId: seed.sourceOperationId,
        freeVersionId: seed.paidVersionId,
      });
      const claim = yield* admit(db, {
        version: 1,
        kind: "lifecycle",
        webhookIdentities: {
          ...seed.input.webhookIdentities,
          operationId: seed.sourceOperationId,
          planVersionId: seed.paidVersionId,
        },
      });
      const before = yield* billingState(db);
      let callbacks = 0;
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
        on: {
          "customer.updated": () => {
            callbacks++;
          },
        },
      };
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, claim), { changed: true });
      const accepted = yield* billingState(db);
      assert.deepStrictEqual(accepted, {
        ...before,
        stripeSubscriptions: before.stripeSubscriptions.map((operation) =>
          operation.id === seed.sourceOperationId
            ? {
                ...operation,
                cancelAtPeriodEnd: true,
                syncedAt: new Date(scheduledAt),
                updatedAt: new Date(scheduledAt),
              }
            : operation,
        ),
        webhookEvents: before.webhookEvents.map((event) => ({
          ...event,
          status: "processed" as const,
          processedAt: new Date(scheduledAt),
          claimId: null,
          claimedAt: null,
          updatedAt: new Date(scheduledAt),
        })),
      });
      assert.strictEqual(callbacks, 1);
      assert.isAbove(transport.requests.length, 0);
      assert.strictEqual(transport.mutations, 0);
      const reads = transport.requests.length;
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate(options, claim), { changed: false });
      assert.deepStrictEqual(yield* billingState(db), accepted);
      assert.strictEqual(transport.requests.length, reads);
      assert.strictEqual(callbacks, 1);
    }),
  );

  it.effect("preserves accepted activation when completion confirmation is lost", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      yield* TestClock.setTime(boundary);
      const transport = makeScheduledFreeTransport(seed);
      const claim = yield* admit(db, seed.input);
      let completionStaged = false;
      let callbacks = 0;
      // Native acceptance precedes this injected confirmation failure. This
      // models caller uncertainty, not an actual transport timeout.
      const uncertain: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db
            .serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, options) {
                  yield* tx.update(table, id, data, options);
                  if (id === claim.eventRowId) completionStaged = true;
                }),
              }),
            )
            .pipe(
              Effect.filterOrFail(
                () => !completionStaged,
                () =>
                  new JazzError({
                    operation: "serializableTransaction",
                    cause: new Error("Injected lost completion confirmation."),
                  }),
              ),
            ),
      };
      const options = {
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
        on: {
          "customer.updated": () => {
            callbacks++;
          },
        },
      };
      const error = yield* Effect.flip(
        consumeSubscriptionUpdate({ ...options, db: uncertain }, claim),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
      assert.strictEqual(callbacks, 0);
      const accepted = yield* billingState(db);
      assert.strictEqual(accepted.webhookEvents[0]!.status, "processed");
      assert.strictEqual(
        accepted.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
        "accepted",
      );
      const target = accepted.subscriptions.find((row) => row.id === seed.targetAssignmentId)!;
      const source = accepted.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
      assert.strictEqual(target.phase, "assigned");
      assert.deepStrictEqual(target.effectiveAt, new Date(boundary));
      assert.deepStrictEqual(target.activationAcceptedAt, new Date(boundary));
      assert.isNotNull(target.activationSequence);
      assert.deepStrictEqual(target.acceptedCoverage, [
        { startsAt: new Date(boundary).toISOString(), endsAt: null },
      ]);
      assert.strictEqual(source.phase, "ended");
      assert.deepStrictEqual(source.endedAt, new Date(boundary));
      assert.strictEqual(source.endSequence, target.activationSequence);
      const entitlements = accepted.entitlements.filter(
        (row) => row.subscriptionId === seed.targetAssignmentId,
      );
      assert.lengthOf(entitlements, 2);
      assert.deepStrictEqual(
        entitlements
          .map(
            (row) => accepted.features.find((feature) => feature.id === row.featureId)!.featureId,
          )
          .sort(),
        ["continued", "fresh"],
      );
      for (const entitlement of entitlements) {
        const feature = accepted.features.find((row) => row.id === entitlement.featureId)!;
        assert.strictEqual(entitlement.limit, 5n);
        assert.strictEqual(entitlement.baseConsumed, 0n);
        assert.isNotEmpty(entitlement.periodId);
        assert.deepStrictEqual(
          entitlement.anchorAt,
          new Date(feature.featureId === "fresh" ? boundary : sourceStartsAt),
        );
        assert.strictEqual(entitlement.periodOrdinal, feature.featureId === "fresh" ? 0n : 1n);
        assert(Array.isArray(entitlement.accountingEvents));
        assert.isAbove(entitlement.accountingEvents.length, 0);
      }
      assert.deepStrictEqual(accepted.reportReceipts, seed.reportReceipts);
      const reads = transport.requests.length;
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate({ ...options, db }, claim), {
        changed: false,
      });
      assert.deepStrictEqual(yield* billingState(db), accepted);
      assert.strictEqual(transport.requests.length, reads);
      assert.strictEqual(callbacks, 0);
    }),
  );

  it.effect("rolls back activation and Allowances when completion persistence fails", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      yield* TestClock.setTime(boundary);
      const transport = makeScheduledFreeTransport(seed);
      const claim = yield* admit(db, seed.input);
      const before = yield* billingState(db);
      let callbacks = 0;
      const failing: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body({
              ...tx,
              update: Effect.fnUntraced(function* (table, id, data, options) {
                yield* tx.update(table, id, data, options);
                if (id === claim.eventRowId)
                  return yield* new JazzError({
                    operation: "update",
                    cause: new Error("Injected completion persistence failure."),
                  });
              }),
            }),
          ),
      };
      const options = {
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
        on: {
          "customer.updated": () => {
            callbacks++;
          },
        },
      };
      const error = yield* Effect.flip(
        consumeSubscriptionUpdate({ ...options, db: failing }, claim),
      );
      assert(error instanceof SynzaError);
      assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.strictEqual(callbacks, 0);
      assert.deepStrictEqual(yield* consumeSubscriptionUpdate({ ...options, db }, claim), {
        changed: true,
      });
      assert.strictEqual(callbacks, 1);
    }),
  );

  it.effect("accepts one replacement under competing notifications", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      const transport = makeScheduledFreeTransport(seed);
      yield* TestClock.setTime(boundary);
      const first = yield* admit(db, seed.input);
      const second = yield* admit(db, {
        ...seed.input,
        webhookIdentities: { ...seed.input.webhookIdentities, eventId: "evt_free_competing" },
      });
      const before = yield* billingState(db);
      let callbacks = 0;
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient },
        on: {
          "customer.updated": () => {
            callbacks++;
          },
        },
      };
      const results = yield* Effect.all(
        [consumeSubscriptionUpdate(options, first), consumeSubscriptionUpdate(options, second)],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(results.filter((result) => result.changed).length, 1);
      const after = yield* billingState(db);
      assert.strictEqual(callbacks, 1);
      assert(after.webhookEvents.every((row) => row.status === "processed"));
      assert.strictEqual(
        after.customers[0]!.billingSequence,
        before.customers[0]!.billingSequence + 1n,
      );
      assert.lengthOf(
        after.entitlements.filter((row) => row.subscriptionId === seed.targetAssignmentId),
        2,
      );
      assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
    }),
  );

  // @lat: [[subscriptions#Scheduled activation]]
  it.effect("accepts the original Free target after exact-boundary source termination", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedScheduledFree(db);
      yield* TestClock.setTime(boundary);
      yield* db.serializableTransaction((tx) =>
        terminateAssignment(tx, app, {
          customerRowId: seed.customerRowId,
          assignmentId: seed.sourceAssignmentId,
          terminatedAt: new Date(boundary),
          verifiedAt: new Date(boundary),
          now: new Date(boundary),
        }),
      );
      const before = yield* billingState(db);
      const transport = makeScheduledFreeTransport(seed);
      transport.subscription.status = "canceled";
      transport.subscription.ended_at = boundary / 1_000;
      const now = boundary + 2 * 86_400_000;
      yield* TestClock.setTime(now);
      const claim = yield* admit(db, {
        ...seed.input,
        webhookIdentities: {
          ...seed.input.webhookIdentities,
          type: "customer.subscription.deleted",
        },
      });
      assert.deepStrictEqual(
        yield* consumeSubscriptionUpdate(
          {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: transport.httpClient },
          },
          claim,
        ),
        { changed: true },
      );
      const after = yield* billingState(db);
      assert.deepStrictEqual(
        after.subscriptions.find((row) => row.id === seed.sourceAssignmentId),
        before.subscriptions.find((row) => row.id === seed.sourceAssignmentId),
      );
      assert.deepStrictEqual(
        after.subscriptions.find((row) => row.id === seed.targetAssignmentId)!.effectiveAt,
        new Date(now),
      );
      assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
    }),
  );
});
