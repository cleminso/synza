import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import { plan } from "synza";
import { acceptReadyVersions, billingTransaction, retainCatalogVersions } from "synza/effect";
import { clearFutureAssignment, scheduleAssignment } from "synza/subscription";

import { makeStripeClient } from "#internal/stripeClient.ts";
import { consumeSubscriptionUpdate } from "#subscription/consumeLifecycleNotification.ts";
import { consumeUpgradeNotification } from "#subscription/consumeUpgradeNotification.ts";
import { preparePaidPurchase } from "#subscription/paidPurchase.storage.ts";
import {
  continuePaidTransition,
  paidTransitionMetadata,
} from "#subscription/paidTransition.provider.ts";
import { makePaidTransitionStore } from "#subscription/paidTransition.storage.ts";
import { prepareScheduleReconciliation } from "#subscription/scheduleReconciliation.service.ts";
import { subscribe } from "#subscription/subscribe.command.ts";
import { readUpgradeNotificationBinding } from "#subscription/upgradeNotificationBinding.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { renewalEndsAt } from "../fixtures/invoicePaid.fixture.ts";
import { boundary, scheduledAt, sourceStartsAt } from "../fixtures/scheduledFree.fixture.ts";
import {
  makeUpgradeTransport,
  seedUpgradePurchase,
  upgradeInput,
} from "../fixtures/upgradePurchase.fixture.ts";

const seedNativeUpgrade = Effect.fnUntraced(function* (db: JazzDb) {
  const seed = yield* seedUpgradePurchase(db);
  yield* billingTransaction(db, (tx) =>
    tx.update(app.synza_stripe_subscription, seed.futureOperationId, {
      accountId: "acct_local",
      livemode: false,
      sourceCancellationRequestId: seed.requestId,
    }),
  );
  return seed;
});

const preparedStore = Effect.fnUntraced(function* (scheduled = false) {
  const db = yield* openWebhookStore();
  const seed = yield* seedNativeUpgrade(db);
  if (scheduled) {
    const versions = yield* retainCatalogVersions(db, app, {
      taxTreatment: "exclusive",
      plans: [
        plan({
          id: "scheduledpaid",
          group: "main",
          price: { amount: 10, interval: "month" },
          includes: [],
        }),
      ],
    });
    yield* acceptReadyVersions(db, app, versions, () => Effect.void);
    seed.targetVersionId = versions[0]!.id;
    yield* billingTransaction(db, (tx) =>
      Effect.gen(function* () {
        yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
          planVersionId: seed.targetVersionId,
          requestedPlanId: "scheduledpaid",
        });
        yield* tx.insert(app.synza_stripe_product, {
          planId: "scheduledpaid",
          planVersionId: seed.targetVersionId,
          stripeProductId: "prod_scheduledpaid",
          stripePriceId: "price_scheduledpaid",
          publicationScope: "acct_local:false",
          mappingVerifiedAt: new Date(scheduledAt),
          recordedAt: new Date(scheduledAt),
          updatedAt: new Date(scheduledAt),
        });
      }),
    );
  }
  yield* billingTransaction(db, (tx) =>
    tx.update(app.synza_stripe_subscription, seed.operationId, {
      preparedSourceOperationId: seed.sourceOperationId,
      preparedSourceItemId: seed.subscriptionItemId,
      preparedSourcePriceId: seed.stripePriceId,
      preparedSourcePeriodStartsAt: new Date(sourceStartsAt),
      preparedSourcePeriodEndsAt: new Date(boundary),
      preparedSourceBillingCycleAnchorAt: new Date(sourceStartsAt),
    }),
  );
  const options = {
    db,
    tables: app,
    operationId: seed.operationId,
    accountId: "acct_local",
    livemode: false,
    acceptClearance: () => Effect.void,
  };
  return { db, seed, options, store: makePaidTransitionStore(options) };
});

function scheduledParameters(
  seed: Effect.Success<ReturnType<typeof seedNativeUpgrade>>,
  operationId: string,
  requestId: string,
) {
  const metadata = paidTransitionMetadata(
    operationId,
    seed.targetVersionId,
    requestId,
    "updateSchedule",
  );
  return {
    end_behavior: "release",
    proration_behavior: "none",
    metadata,
    phases: [
      {
        start_date: sourceStartsAt / 1000,
        end_date: boundary / 1000,
        items: [{ price: seed.stripePriceId, quantity: 1 }],
        metadata: {},
        proration_behavior: "none",
      },
      {
        start_date: boundary / 1000,
        duration: { interval: "month", interval_count: 1 },
        items: [{ price: "price_scheduledpaid", quantity: 1 }],
        metadata,
        proration_behavior: "none",
        billing_cycle_anchor: "phase_start",
      },
    ],
  };
}

// @lat: [[stripeExecution#Completion and recovery]]
describe("native operation correlation", () => {
  it.effect("continues the original reused schedule after its mutable association clears", () =>
    Effect.gen(function* () {
      const { db, seed, store } = yield* preparedStore(true);
      const originalScheduleId = "sub_sched_reused";
      const update = yield* store.prepare(
        "updateSchedule",
        `/v1/subscription_schedules/${originalScheduleId}`,
        originalScheduleId,
        (requestId) => scheduledParameters(seed, seed.operationId, requestId),
      );
      yield* store.finish(update.request);
      yield* store.confirm(update.request, originalScheduleId);
      const parameters = scheduledParameters(seed, seed.operationId, update.request.requestId);
      const schedule = {
        id: originalScheduleId,
        object: "subscription_schedule",
        status: "active",
        customer: seed.stripeCustomerId,
        subscription: seed.subscriptionId,
        livemode: false,
        metadata: parameters.metadata,
        end_behavior: "release",
        current_phase: { start_date: sourceStartsAt / 1000, end_date: boundary / 1000 },
        phases: parameters.phases.map((phase, index) => ({
          ...phase,
          end_date: index === 0 ? boundary / 1000 : renewalEndsAt / 1000,
        })),
      };
      const transport = makeUpgradeTransport(seed);
      transport.subscription.schedule = null;
      transport.subscription.cancel_at_period_end = false;
      transport.subscription.cancel_at = null;
      let creates = 0;
      const httpClient: Stripe.HttpClient = {
        ...transport.httpClient,
        makeRequest: async (...args) => {
          const url = new URL(args[2], "https://stripe.invalid");
          if (!url.pathname.startsWith("/v1/subscription_schedules"))
            return transport.httpClient.makeRequest(...args);
          const data =
            args[3] === "POST" && url.pathname === "/v1/subscription_schedules"
              ? (creates++, { ...schedule, id: "sub_sched_replacement" })
              : schedule;
          return {
            getStatusCode: () => 200,
            getHeaders: () => ({}),
            getRawResponse: () => data,
            toJSON: async () => data,
            toStream: () => {
              throw new Error("Unexpected stream.");
            },
          };
        },
      };
      const stripe = yield* makeStripeClient("unused-local-key", { httpClient });
      const result = yield* Effect.result(
        continuePaidTransition(
          {
            stripe,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient },
            store,
          },
          {
            kind: "schedule",
            operationId: seed.operationId,
            planVersionId: seed.targetVersionId,
            accountId: "acct_local",
            livemode: false,
            stripeCustomerId: seed.stripeCustomerId,
            sourceSubscriptionId: seed.subscriptionId,
            sourceItemId: seed.subscriptionItemId,
            sourcePriceId: seed.stripePriceId,
            boundary: boundary / 1000,
            targetPriceId: "price_scheduledpaid",
            targetInterval: "month",
          },
        ),
      );
      assert.strictEqual(creates, 0);
      assert.strictEqual(result._tag, "Success");
      const after = (yield* db.all(
        app.synza_stripe_subscription.where({ id: seed.operationId }),
      ))[0]!;
      assert.strictEqual(after.originalScheduleId, originalScheduleId);
      assert.strictEqual(after.scheduleUpdateRequestId, update.request.requestId);
      assert.isNull(after.scheduleCreateRequestId);
      assert.lengthOf(after.retainedRequests!, 1);
      const forbidden = yield* Effect.result(
        store.prepare("createSchedule", "/v1/subscription_schedules", undefined, () => ({
          from_subscription: seed.subscriptionId,
        })),
      );
      assert.strictEqual(forbidden._tag, "Failure");
      assert.deepStrictEqual(
        (yield* db.all(app.synza_stripe_subscription.where({ id: seed.operationId })))[0]!,
        after,
      );
    }),
  );

  it.effect.each(["original", "wrong"] as const)(
    "correlates a delayed creation delivery after reuse only with its %s key",
    (key) =>
      Effect.gen(function* () {
        const { db, seed, options } = yield* preparedStore(true);
        const originalScheduleId = "sub_sched_reused";
        const creationRequestId = crypto.randomUUID();
        const successorId = yield* billingTransaction(db, (tx) =>
          Effect.gen(function* () {
            yield* clearFutureAssignment(tx, app, {
              customerRowId: seed.customerRowId,
              sourceAssignmentId: seed.sourceAssignmentId,
              futureAssignmentId: seed.targetAssignmentId,
              now: new Date(scheduledAt),
            });
            const assignmentId = yield* scheduleAssignment(tx, app, {
              customerRowId: seed.customerRowId,
              sourceAssignmentId: seed.sourceAssignmentId,
              planVersionId: seed.targetVersionId,
              scheduledFor: new Date(boundary),
              now: new Date(scheduledAt),
            });
            yield* clearFutureAssignment(tx, app, {
              customerRowId: seed.customerRowId,
              sourceAssignmentId: seed.sourceAssignmentId,
              futureAssignmentId: assignmentId,
              now: new Date(scheduledAt),
            });
            yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
              accountId: "acct_local",
              livemode: false,
              outcome: "scheduled",
              originalScheduleId,
              scheduleCreateRequestId: creationRequestId,
              scheduleUpdateRequestId: crypto.randomUUID(),
              resultAssignmentId: assignmentId,
              retainedRequests: [],
            });
            const successor = yield* tx.insert(app.synza_stripe_subscription, {
              customerId: seed.customerRowId,
              sourceAssignmentId: seed.sourceAssignmentId,
              sourceSubscriptionId: seed.subscriptionId,
              planVersionId: seed.targetVersionId,
              requestedTransition: "selectPlan",
              requestedPlanId: "scheduledpaid",
              requestKey: crypto.randomUUID(),
              outcome: "unresolved",
              preparedSourceOperationId: seed.sourceOperationId,
              preparedSourceItemId: seed.subscriptionItemId,
              preparedSourcePriceId: seed.stripePriceId,
              preparedSourcePeriodStartsAt: new Date(sourceStartsAt),
              preparedSourcePeriodEndsAt: new Date(boundary),
              preparedSourceBillingCycleAnchorAt: new Date(sourceStartsAt),
              recordedAt: new Date(scheduledAt),
              updatedAt: new Date(scheduledAt),
            });
            return successor.id;
          }),
        );
        yield* makePaidTransitionStore({ ...options, operationId: successorId }).prepare(
          "updateSchedule",
          `/v1/subscription_schedules/${originalScheduleId}`,
          originalScheduleId,
          (requestId) => scheduledParameters(seed, successorId, requestId),
        );
        const before = yield* billingState(db);
        const transport = makeUpgradeTransport(seed);
        const execution = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        const prepared = yield* Effect.result(
          prepareScheduleReconciliation(execution, {
            kind: "schedule",
            eventId: `evt_delayed_creation_${key}`,
            type: "subscription_schedule.created",
            apiVersion: seed.input.apiVersion,
            accountId: "acct_local",
            livemode: false,
            stripeCustomerId: seed.stripeCustomerId,
            scheduleId: originalScheduleId,
            subscriptionId: seed.subscriptionId,
            releasedSubscriptionId: null,
            requestKey: key === "original" ? creationRequestId : crypto.randomUUID(),
            operationId: null,
            planVersionId: null,
            metadataRequestId: null,
          }),
        );
        assert.strictEqual(prepared._tag, key === "original" ? "Success" : "Failure");
        if (prepared._tag === "Success")
          assert.deepStrictEqual(yield* billingTransaction(db, prepared.success.accept), {
            changed: false,
          });
        assert.deepStrictEqual(yield* billingState(db), before);
        assert.isEmpty(transport.requests);
      }),
  );

  it.effect("does not attribute another request's cancellation before the native checkpoint", () =>
    Effect.gen(function* () {
      const { db, seed, options, store } = yield* preparedStore();
      const versions = yield* retainCatalogVersions(db, app, {
        taxTreatment: "exclusive",
        currency: "eur",
        plans: [
          plan({
            id: "eurotarget",
            group: "main",
            price: { amount: 30, interval: "month" },
            includes: [],
          }),
        ],
      });
      yield* acceptReadyVersions(db, app, versions, () => Effect.void);
      const targetVersionId = versions[0]!.id;
      yield* billingTransaction(db, (tx) =>
        tx.update(app.synza_stripe_subscription, seed.operationId, {
          planVersionId: targetVersionId,
          requestedPlanId: "eurotarget",
        }),
      );
      const cancellation = yield* store.prepare(
        "cancelAtPeriodEnd",
        `/v1/subscriptions/${seed.subscriptionId}`,
        seed.subscriptionId,
        (requestId) => ({
          cancel_at_period_end: true,
          metadata: {
            synza_operation_id: seed.operationId,
            synza_plan_version_id: targetVersionId,
            synza_request_id: requestId,
            synza_transition_step: "cancelAtPeriodEnd",
          },
        }),
      );
      yield* store.finish(cancellation.request);
      const transport = makeUpgradeTransport(seed);
      Object.assign(transport.subscription.metadata, {
        synza_operation_id: seed.operationId,
        synza_plan_version_id: targetVersionId,
        synza_request_id: "another-request",
        synza_transition_step: "cancelAtPeriodEnd",
      });
      transport.subscription.cancel_at_period_end = true;
      transport.subscription.cancel_at = boundary / 1000;
      transport.subscription.schedule = null;
      const execution = {
        ...options,
        apiKey: "unused-local-key",
        stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
      };
      const receipt = yield* receiveWebhookEvent(execution, {
        kind: "lifecycle",
        eventId: "evt_native_wrong_cancellation",
        type: "customer.subscription.updated",
        apiVersion: seed.input.apiVersion,
        accountId: "acct_local",
        livemode: false,
        stripeCustomerId: seed.stripeCustomerId,
        subscriptionId: seed.subscriptionId,
        operationId: seed.operationId,
        planVersionId: targetVersionId,
      });
      const claim = (yield* claimWebhookEvent(execution, receipt))!;
      const before = yield* billingState(db);
      const result = yield* Effect.result(consumeSubscriptionUpdate(execution, claim));
      assert.strictEqual(result._tag, "Failure");
      assert.deepStrictEqual(yield* billingState(db), before);
      assert.isEmpty(transport.mutations);
    }),
  );

  it.effect.each(["partial scope", "partial upgrade", "conflicting request"] as const)(
    "rejects %s without changing original recovery evidence",
    (corruption) =>
      Effect.gen(function* () {
        const { db, seed, store } = yield* preparedStore();
        const prepared = yield* store.prepare(
          "cancelAtPeriodEnd",
          `/v1/subscriptions/${seed.subscriptionId}`,
          seed.subscriptionId,
          (requestId) => ({
            cancel_at_period_end: true,
            metadata: {
              synza_operation_id: seed.operationId,
              synza_plan_version_id: seed.targetVersionId,
              synza_request_id: requestId,
              synza_transition_step: "cancelAtPeriodEnd",
            },
          }),
        );
        yield* store.finish(prepared.request);
        yield* store.confirm(prepared.request, seed.subscriptionId);
        yield* billingTransaction(db, (tx) =>
          tx.update(app.synza_stripe_subscription, seed.operationId, {
            ...(corruption === "partial scope" ? { accountId: null } : {}),
            ...(corruption === "partial upgrade" ? { upgradeRequestId: crypto.randomUUID() } : {}),
            ...(corruption === "conflicting request"
              ? { sourceCancellationRequestId: crypto.randomUUID() }
              : {}),
          }),
        );
        const before = yield* billingState(db);
        const error = yield* Effect.flip(store.read());
        assert.strictEqual(error.code, "OUTCOME_UNKNOWN");
        assert.deepStrictEqual(yield* billingState(db), before);
      }),
  );

  it.effect("binds an accepted upgrade after finished JSON is removed", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedNativeUpgrade(db);
      const transport = makeUpgradeTransport(seed);
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        approvedReturnOrigins: ["https://example.test"],
        stripeConfig: { httpClient: transport.httpClient },
      };
      yield* subscribe(options, {
        customerId: seed.customerId,
        planId: "higher",
        requestKey: seed.requestKey,
        successUrl: "https://example.test/success",
        cancelUrl: "https://example.test/cancel",
      });
      transport.pay();
      transport.apply();
      const input = upgradeInput(seed, transport);
      const receipt = yield* receiveWebhookEvent(options, input);
      const claim = (yield* claimWebhookEvent(options, receipt))!;
      yield* consumeUpgradeNotification(options, claim);
      const operation = (yield* db.all(
        app.synza_stripe_subscription.where({ id: seed.operationId }),
      ))[0]!;
      assert.propertyVal(operation, "upgradeInvoiceId", transport.invoice.id);
      assert.propertyVal(operation, "accountId", "acct_local");
      assert.deepStrictEqual(operation.retainedRequests, []);
      // The mutable provider pointer must not replace the original invoice.
      transport.subscription.latest_invoice = "in_unrelated_latest";
      const binding = yield* billingTransaction(db, (tx) =>
        readUpgradeNotificationBinding(tx, options, input),
      );
      assert.strictEqual(binding?.operation.id, seed.operationId);
      assert.propertyVal(binding!.operation, "upgradeInvoiceId", transport.invoice.id);
      const next = yield* billingTransaction(db, (tx) =>
        tx.insert(app.synza_stripe_subscription, {
          customerId: seed.customerRowId,
          planVersionId: seed.highestVersionId,
          requestedTransition: "selectPlan",
          requestedPlanId: "highest",
          requestKey: crypto.randomUUID(),
          outcome: "unresolved",
          sourceAssignmentId: operation.resultAssignmentId,
          sourceSubscriptionId: seed.subscriptionId,
          recordedAt: new Date(scheduledAt),
          updatedAt: new Date(scheduledAt),
        }),
      );
      const stripe = yield* makeStripeClient(options.apiKey, options.stripeConfig);
      const prepared = yield* preparePaidPurchase(options, stripe, next.id);
      assert.strictEqual(prepared.fact.invoiceId, transport.invoice.id);
      assert.isFalse(
        transport.requests.some((request) =>
          request.path.includes("/v1/invoices/in_unrelated_latest"),
        ),
      );
    }),
  );

  it.effect("checkpoints immutable schedule identity and retains unfinished phase context", () =>
    Effect.gen(function* () {
      const { db, seed, store } = yield* preparedStore(true);
      const create = yield* store.prepare(
        "createSchedule",
        "/v1/subscription_schedules",
        undefined,
        () => ({ from_subscription: seed.subscriptionId }),
      );
      yield* store.finish(create.request);
      yield* store.confirm(create.request, "sub_sched_original");
      const update = yield* store.prepare(
        "updateSchedule",
        "/v1/subscription_schedules/sub_sched_original",
        "sub_sched_original",
        (requestId) => scheduledParameters(seed, seed.operationId, requestId),
      );
      yield* store.finish(update.request);
      yield* store.confirm(update.request, "sub_sched_original");
      const operation = (yield* db.all(
        app.synza_stripe_subscription.where({ id: seed.operationId }),
      ))[0]!;
      assert.propertyVal(operation, "originalScheduleId", "sub_sched_original");
      assert.propertyVal(operation, "scheduleCreateRequestId", create.request.requestId);
      assert.propertyVal(operation, "scheduleUpdateRequestId", update.request.requestId);
      const expectedRequest = {
        ...update.request,
        outcome: "verifiedResult" as const,
        observedResourceId: "sub_sched_original",
        senderFinishedAt: new Date(scheduledAt).toISOString(),
      };
      assert.deepStrictEqual<unknown>(
        operation.retainedRequests!.find(
          (request) => request.requestId === update.request.requestId,
        ),
        expectedRequest,
      );
      yield* billingTransaction(db, (tx) =>
        tx.update(app.synza_stripe_subscription, seed.operationId, {
          subscriptionScheduleId: null,
        }),
      );
      assert.propertyVal(
        (yield* db.all(app.synza_stripe_subscription.where({ id: seed.operationId })))[0]!,
        "originalScheduleId",
        "sub_sched_original",
      );
      const assignmentId = yield* billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          yield* clearFutureAssignment(tx, app, {
            customerRowId: seed.customerRowId,
            sourceAssignmentId: seed.sourceAssignmentId,
            futureAssignmentId: seed.targetAssignmentId,
            now: new Date(scheduledAt),
          });
          const id = yield* scheduleAssignment(tx, app, {
            customerRowId: seed.customerRowId,
            sourceAssignmentId: seed.sourceAssignmentId,
            planVersionId: seed.targetVersionId,
            scheduledFor: new Date(boundary),
            now: new Date(scheduledAt),
          });
          yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
            outcome: "scheduled",
            resultAssignmentId: id,
          });
          return id;
        }),
      );
      const acceptedSchedule = (yield* db.all(
        app.synza_stripe_subscription.where({ id: seed.operationId }),
      ))[0]!;
      assert.deepStrictEqual<unknown>(
        acceptedSchedule.retainedRequests!.find(
          (request) => request.requestId === update.request.requestId,
        ),
        expectedRequest,
      );
      yield* TestClock.setTime(scheduledAt + 1000);
      yield* store.finish(update.request);
      const scheduled = (yield* db.all(
        app.synza_stripe_subscription.where({ id: seed.operationId }),
      ))[0]!;
      assert.deepStrictEqual<unknown>(
        scheduled.retainedRequests!.find(
          (request) => request.requestId === update.request.requestId,
        ),
        { ...expectedRequest, senderFinishedAt: new Date(scheduledAt + 1000).toISOString() },
      );
      yield* billingTransaction(db, (tx) =>
        clearFutureAssignment(tx, app, {
          customerRowId: seed.customerRowId,
          sourceAssignmentId: seed.sourceAssignmentId,
          futureAssignmentId: assignmentId,
          now: new Date(scheduledAt + 1000),
        }),
      );
      yield* store.finish(update.request);
      assert.deepStrictEqual(
        (yield* db.all(app.synza_stripe_subscription.where({ id: seed.operationId })))[0]!
          .retainedRequests,
        [],
      );
      const replay = yield* prepareScheduleReconciliation(
        {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: makeUpgradeTransport(seed).httpClient },
        },
        {
          kind: "schedule",
          eventId: "evt_native_schedule_late",
          type: "subscription_schedule.released",
          apiVersion: seed.input.apiVersion,
          accountId: "acct_local",
          livemode: false,
          stripeCustomerId: seed.stripeCustomerId,
          scheduleId: "sub_sched_original",
          subscriptionId: seed.subscriptionId,
          releasedSubscriptionId: seed.subscriptionId,
          requestKey: null,
          operationId: null,
          planVersionId: null,
          metadataRequestId: null,
        },
      );
      assert.deepStrictEqual(yield* billingTransaction(db, replay.accept), { changed: false });
    }),
  );
});
