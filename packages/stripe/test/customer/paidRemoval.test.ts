import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";
import type Stripe from "stripe";

import {
  deleteStripeOwnedRecords,
  prepareStripeCustomerRemoval,
} from "#customer/removeStripeCustomer.command.ts";
import { stripeRequestOptions } from "#internal/stripeRequest.ts";
import type { RequestStep } from "#jazz/stripe.payloads.ts";
import { consumeSubscriptionUpdate } from "#subscription/consumeLifecycleNotification.ts";
import { continuePaidPurchase } from "#subscription/paidPurchase.service.ts";
import { claimWebhookEvent } from "#webhook/attempts.ts";
import { consumeInvoicePaid } from "#webhook/consumeInvoicePaid.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { makeInvoicePaidTransport, renewalEndsAt } from "../fixtures/invoicePaid.fixture.ts";
import { boundary, scheduledAt, sourceStartsAt } from "../fixtures/scheduledFree.fixture.ts";
import { seedUpgradePurchase, makeUpgradeTransport } from "../fixtures/upgradePurchase.fixture.ts";

// @lat: [[stripeExecution#Customer removal coordination]]
// Real Jazz acceptance and SDK HTTP doubles. Removal must not resume billing.
describe("interrupted paid removal", () => {
  it.effect.each(["owned", "wrongCustomer", "wrongMode", "wrongRequestScope"] as const)(
    "removes after accepted external schedule release: %s",
    (ownership) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        transport.subscription.schedule = transport.schedule.id;
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_stripe_subscription, seed.sourceOperationId, {
              subscriptionScheduleId: transport.schedule.id,
            });
            yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
              requestedTransition: "resume",
              requestedPlanId: "paid",
              planVersionId: seed.paidVersionId,
            });
          }),
        );
        let removing = false;
        let failedSourceRead = false;
        let deleted = false;
        const requests: Array<[string, string]> = [];
        const reply = (data: unknown, status = 200): Stripe.HttpClientResponse => ({
          getStatusCode: () => status,
          getHeaders: () => ({}),
          getRawResponse: () => data,
          toJSON: async () => data,
          toStream: () => {
            throw new Error("Unexpected stream.");
          },
        });
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "released-external-schedule-removal",
          makeRequest: async (...args) => {
            const [, , path, method] = args;
            const url = new URL(path, "https://stripe.invalid");
            requests.push([method, url.pathname]);
            if (
              !removing &&
              method === "GET" &&
              url.pathname === `/v1/subscriptions/${seed.subscriptionId}` &&
              transport.schedule.status === "released"
            ) {
              failedSourceRead = true;
              return reply(
                {
                  error: {
                    type: "invalid_request_error",
                    message: "Injected source read failure after accepted schedule release.",
                  },
                },
                400,
              );
            }
            if (removing && url.pathname === `/v1/customers/${seed.stripeCustomerId}`) {
              if (method === "DELETE") deleted = true;
              return reply({
                id: seed.stripeCustomerId,
                livemode: false,
                ...(deleted ? { deleted: true } : {}),
              });
            }
            if (
              removing &&
              ["/v1/checkout/sessions", "/v1/subscription_schedules"].includes(url.pathname)
            )
              return reply({ object: "list", data: [], has_more: false });
            return transport.httpClient.makeRequest(...args);
          },
        };
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient, maxNetworkRetries: 0 },
        };
        const interrupted = yield* Effect.result(
          continuePaidPurchase(options, seed.operationId, {
            successUrl: "https://example.test/success",
            cancelUrl: "https://example.test/cancel",
            approvedReturnOrigins: ["https://example.test"],
          }),
        );
        assert.strictEqual(interrupted._tag, "Failure");
        assert.isTrue(failedSourceRead);
        const released = yield* billingState(db);
        const operation = released.stripeSubscriptions.find((row) => row.id === seed.operationId)!;
        const release = operation.retainedRequests!.find(
          (request) => request.step === "releaseSchedule",
        )!;
        assert.strictEqual(operation.outcome, "unresolved");
        assert.strictEqual(release.outcome, "verifiedResult");
        assert.strictEqual(release.targetResourceId, transport.schedule.id);
        assert.strictEqual(release.observedResourceId, transport.schedule.id);
        assert.isString(release.senderFinishedAt);
        assert.isTrue(
          released.stripeSubscriptions.every((row) => row.subscriptionScheduleId === null),
        );
        assert.isTrue(released.stripeSubscriptions.every((row) => row.originalScheduleId === null));
        assert.strictEqual(transport.schedule.status, "released");
        assert.strictEqual(
          released.subscriptions.find((row) => row.id === seed.targetAssignmentId)!.phase,
          "scheduled",
        );
        assert.deepStrictEqual(
          requests.filter(([method]) => method !== "GET"),
          [["POST", `/v1/subscription_schedules/${transport.schedule.id}/release`]],
        );
        const removalId = crypto.randomUUID();
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
            if (ownership === "wrongRequestScope")
              yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
                retainedRequests: operation.retainedRequests!.map((request) => ({
                  ...request,
                  accountId: "acct_other",
                })),
              });
          }),
        );
        if (ownership === "wrongCustomer") transport.schedule.customer = "cus_other";
        if (ownership === "wrongMode") transport.schedule.livemode = true;
        removing = true;
        const startsAt = requests.length;
        const beforeRemoval = yield* billingState(db);
        const result = yield* Effect.result(
          prepareStripeCustomerRemoval(options, seed.customerRowId, removalId),
        );
        const cleanupRequests = requests.slice(startsAt);
        assert.strictEqual(result._tag, ownership === "owned" ? "Success" : "Failure");
        assert.strictEqual(deleted, ownership === "owned");
        assert.deepStrictEqual(
          cleanupRequests.filter(([method]) => method !== "GET"),
          ownership === "owned" ? [["DELETE", `/v1/customers/${seed.stripeCustomerId}`]] : [],
        );
        if (ownership !== "wrongRequestScope")
          assert.isTrue(
            cleanupRequests.some(
              ([method, path]) =>
                method === "GET" && path === `/v1/subscription_schedules/${transport.schedule.id}`,
            ),
          );
        if (result._tag === "Success") yield* db.serializableTransaction(result.success);
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, beforeRemoval.subscriptions);
        assert.deepStrictEqual(after.entitlements, beforeRemoval.entitlements);
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          ownership === "owned" ? "confirmedFailure" : "unresolved",
        );
      }),
  );

  for (const mode of [
    "resumeRelease",
    "resumeUngroupedUnsent",
    "resumeUngroupedClear",
    "freeUngrouped",
    "scheduleUngrouped",
    "freeUnsent",
    "freeCancel",
    "scheduleUnsent",
    "scheduleClear",
    "createMissing",
    "unfinished",
    "wrongOwner",
    "wrongTarget",
    "extraParameter",
    "duplicateStep",
    "lateMutation",
    "lateNonterminal",
    "lostCheckpoint",
    "wrongMode",
    "wrongMethod",
    "wrongVersion",
    "wrongMetadata",
    "unsafeSchedule",
    "scheduleNonterminal",
    "createWrongOwner",
    "createDuplicate",
    "createLostCheckpoint",
    "createChangedPlan",
    "createMarkerLost",
    "createVerifiedMarkerLost",
    "createMissingMarkerLost",
    "badCurrentMetadata",
    "changedBeforeAcceptance",
    "unownedSchedule",
    "scheduleCreated",
    "scheduleRenewedEnded",
    "scheduleMissingPreparation",
    "scheduleConflictingPreparation",
  ] as const) {
    it.effect(`handles ${mode} without allocation or new billing requests`, () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedUpgradePurchase(db);
        const transport = makeUpgradeTransport(seed);
        const resume = mode.startsWith("resume");
        const free = mode.startsWith("free");
        const removalId = crypto.randomUUID();
        const requestId = crypto.randomUUID();
        let targetVersionId = seed.targetVersionId;
        let planId = "higher";
        if (resume) {
          const source = (yield* db.all(
            app.synza_subscriptions.where({ id: seed.sourceAssignmentId }),
          ))[0]!;
          targetVersionId = source.planVersionId;
          planId = "paid";
        }
        if (free) {
          const target = (yield* db.all(app.synza_products)).find((row) => row.planId === "free")!;
          targetVersionId = target.id;
          planId = "free";
        }
        const scheduleId = "sub_sched_removal";
        const metadata = (step: string) => ({
          synza_operation_id: seed.operationId,
          synza_plan_version_id: targetVersionId,
          synza_request_id: requestId,
          synza_transition_step: step,
        });
        const create = mode.startsWith("create");
        const update = [
          "lateMutation",
          "lateNonterminal",
          "lostCheckpoint",
          "unsafeSchedule",
          "scheduleNonterminal",
          "badCurrentMetadata",
          "unownedSchedule",
          "scheduleCreated",
          "scheduleRenewedEnded",
          "scheduleMissingPreparation",
          "scheduleConflictingPreparation",
        ].includes(mode);
        const release = mode === "resumeRelease";
        const step = free ? "cancelAtPeriodEnd" : "clearCancellation";
        let request: RequestStep = {
          requestId,
          step: create
            ? "createSchedule"
            : release
              ? "releaseSchedule"
              : update
                ? "updateSchedule"
                : step,
          outcome: "unresolved",
          accountId: "acct_local",
          livemode: false,
          method: "POST",
          apiVersion: stripeRequestOptions.apiVersion,
          firstAttemptAt: new Date(scheduledAt).toISOString(),
          ...(mode === "unfinished" || mode.endsWith("MarkerLost")
            ? {}
            : { senderFinishedAt: new Date(scheduledAt).toISOString() }),
          ...(mode === "createVerifiedMarkerLost"
            ? { outcome: "verifiedResult", observedResourceId: scheduleId }
            : {}),
          route: create
            ? "/v1/subscription_schedules"
            : release
              ? `/v1/subscription_schedules/${scheduleId}/release`
              : update
                ? `/v1/subscription_schedules/${scheduleId}`
                : `/v1/subscriptions/${seed.subscriptionId}`,
          ...(create
            ? {}
            : { targetResourceId: release || update ? scheduleId : seed.subscriptionId }),
          parameters: create
            ? { from_subscription: seed.subscriptionId }
            : release
              ? { preserve_cancel_date: true }
              : update
                ? {
                    end_behavior: "release",
                    proration_behavior: "none",
                    metadata: metadata("updateSchedule"),
                    phases: [
                      {
                        start_date: sourceStartsAt / 1000,
                        end_date: boundary / 1000,
                        items: [{ price: seed.stripePriceId, quantity: 1 }],
                        metadata: mode === "badCurrentMetadata" ? { malformed: 1 } : {},
                        proration_behavior: "none",
                      },
                      {
                        start_date: boundary / 1000,
                        duration: { interval: "month", interval_count: 1 },
                        items: [{ price: "price_higher", quantity: 1 }],
                        metadata: metadata("updateSchedule"),
                        proration_behavior: "none",
                        billing_cycle_anchor: "phase_start",
                        collection_method: "charge_automatically",
                        ...(mode === "unsafeSchedule"
                          ? { add_invoice_items: [{ price: "price_other" }] }
                          : {}),
                      },
                    ],
                  }
                : { cancel_at_period_end: free, metadata: metadata(step) },
        };
        if (mode === "wrongOwner") request = { ...request, accountId: "acct_other" };
        if (mode === "wrongTarget") request = { ...request, targetResourceId: "sub_other" };
        if (mode === "wrongMode") request = { ...request, livemode: true };
        if (mode === "wrongMethod") request = { ...request, method: "DELETE" };
        if (mode === "wrongVersion") request = { ...request, apiVersion: "wrong" };
        if (mode === "wrongMetadata")
          request = {
            ...request,
            parameters: {
              ...request.parameters,
              metadata: { ...metadata(step), synza_operation_id: crypto.randomUUID() },
            },
          };
        if (mode === "extraParameter")
          request = { ...request, parameters: { ...request.parameters, trial_end: "now" } };
        const unsent = mode.endsWith("Unsent");
        const { ownedEmptyMetadataKeys: _, ...storedRequest } = request;
        const retainedRequests = unsent ? [] : [storedRequest];
        let scheduleCreateRequestId = mode === "createVerifiedMarkerLost" ? requestId : null;
        if (mode === "duplicateStep") {
          const duplicateId = crypto.randomUUID();
          retainedRequests.push({
            ...storedRequest,
            requestId: duplicateId,
            parameters: {
              ...request.parameters,
              metadata: { ...metadata(step), synza_request_id: duplicateId },
            },
          });
        }
        if (mode === "scheduleCreated") {
          const createId = crypto.randomUUID();
          scheduleCreateRequestId = createId;
          const { targetResourceId: _, ...creation } = storedRequest;
          retainedRequests.unshift({
            ...creation,
            requestId: createId,
            route: "/v1/subscription_schedules",
            step: "createSchedule",
            outcome: "verifiedResult",
            observedResourceId: scheduleId,
            parameters: { from_subscription: seed.subscriptionId },
          });
        }
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            if (mode.includes("Ungrouped")) {
              const source = (yield* tx.all(
                app.synza_subscriptions.where({ id: seed.sourceAssignmentId }),
              ))[0]!;
              yield* tx.update(app.synza_products, source.planVersionId, { groupId: null });
            }
            if (!resume && !free)
              yield* tx.update(app.synza_products, targetVersionId, { amountMinor: 1000n });
            if (mode !== "scheduleRenewedEnded")
              yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
            // Updates use the immutable binding; release cleanup uses its frozen
            // request target after clearance has removed the mutable attachment.
            if (update && mode !== "unownedSchedule" && mode !== "scheduleCreated")
              yield* tx.update(app.synza_stripe_subscription, seed.futureOperationId, {
                originalScheduleId: scheduleId,
              });
            yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
              accountId: "acct_local",
              livemode: false,
              ...(scheduleCreateRequestId
                ? {
                    originalScheduleId: scheduleId,
                    scheduleCreateRequestId,
                  }
                : {}),
              requestedTransition: resume ? "resume" : "selectPlan",
              planVersionId: targetVersionId,
              requestedPlanId: planId,
              retainedRequests,
              preparedSourceOperationId:
                mode === "scheduleMissingPreparation" ? null : seed.sourceOperationId,
              preparedSourceItemId:
                mode === "scheduleMissingPreparation" ? null : seed.subscriptionItemId,
              preparedSourcePriceId:
                mode === "scheduleMissingPreparation" ? null : seed.stripePriceId,
              preparedSourcePeriodStartsAt:
                mode === "scheduleMissingPreparation" ? null : new Date(sourceStartsAt),
              preparedSourcePeriodEndsAt:
                mode === "scheduleMissingPreparation"
                  ? null
                  : new Date(boundary + (mode === "scheduleConflictingPreparation" ? 1000 : 0)),
              preparedSourceBillingCycleAnchorAt:
                mode === "scheduleMissingPreparation" ? null : new Date(sourceStartsAt),
            });
          }),
        );
        if (mode === "scheduleRenewedEnded") {
          // A stopped schedule update does not prevent paid renewal. External
          // termination then accepts a newer item observation without applying it.
          const renewal = makeInvoicePaidTransport(seed);
          const invoiceOptions = {
            db,
            tables: app,
            apiKey: "unused-local-key",
            stripeConfig: { httpClient: renewal.httpClient, maxNetworkRetries: 0 },
          };
          yield* TestClock.setTime(boundary);
          const renewalReceipt = yield* receiveWebhookEvent(invoiceOptions, seed.input);
          const renewalClaim = (yield* claimWebhookEvent(invoiceOptions, renewalReceipt))!;
          yield* consumeInvoicePaid(invoiceOptions, renewalClaim);
          const renewed = yield* billingState(db);
          assert.isTrue(
            renewed.stripeInvoices.some(
              (invoice) => invoice.invoiceId === "in_renewal" && invoice.status === "paid",
            ),
          );
          transport.subscription.items.data[0]!.current_period_start = boundary / 1000;
          transport.subscription.items.data[0]!.current_period_end = renewalEndsAt / 1000;
          transport.subscription.status = "canceled";
          transport.subscription.ended_at = boundary / 1000 + 1;
          transport.subscription.cancel_at_period_end = false;
          transport.subscription.cancel_at = null;
          transport.subscription.metadata = {
            synza_operation_id: seed.sourceOperationId,
            synza_plan_version_id: seed.paidVersionId,
          };
          yield* TestClock.setTime(boundary + 2000);
          const lifecycleOptions = {
            ...invoiceOptions,
            stripeConfig: { httpClient: transport.httpClient, maxNetworkRetries: 0 },
          };
          const termination = yield* receiveWebhookEvent(lifecycleOptions, {
            kind: "lifecycle",
            eventId: "evt_removal_source_ended_after_renewal",
            type: "customer.subscription.deleted",
            apiVersion: seed.input.apiVersion,
            accountId: seed.input.accountId,
            livemode: seed.input.livemode,
            stripeCustomerId: seed.input.stripeCustomerId,
            subscriptionId: seed.input.subscriptionId,
            operationId: seed.input.operationId,
            planVersionId: seed.input.planVersionId,
          });
          const terminationClaim = (yield* claimWebhookEvent(lifecycleOptions, termination))!;
          yield* consumeSubscriptionUpdate(lifecycleOptions, terminationClaim);
          const ended = yield* billingState(db);
          assert.strictEqual(
            ended.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.phase,
            "ended",
          );
          assert.strictEqual(
            ended.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
            "unresolved",
          );
          const observedSource = ended.stripeSubscriptions.find(
            (row) => row.id === seed.sourceOperationId,
          )!;
          assert.deepStrictEqual(observedSource.currentPeriodStartAt, new Date(boundary));
          assert.deepStrictEqual(observedSource.currentPeriodEndAt, new Date(renewalEndsAt));
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_customers, seed.customerRowId, { removalId }),
          );
        }
        const before = yield* billingState(db);
        let deleted = false;
        let canceled = false;
        let scheduleCompleted = false;
        const late = mode === "lateMutation" || mode === "lateNonterminal";
        const lateSubscription = {
          ...structuredClone(transport.subscription),
          id: "sub_late_removal",
        };
        let rejectedCheckpoint = false;
        let rejectedCreationCheckpoint = false;
        const mutations: string[] = [];
        const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
        const schedule = () => ({
          id: scheduleId,
          customer: seed.stripeCustomerId,
          livemode: false,
          status: scheduleCompleted ? "completed" : canceled ? "canceled" : "active",
          subscription: scheduleCompleted ? lateSubscription.id : seed.subscriptionId,
          released_subscription: null,
        });
        const reply = (value: unknown): Stripe.HttpClientResponse => ({
          getStatusCode: () => 200,
          getHeaders: () => ({}),
          getRawResponse: () => value,
          toJSON: async () => value,
          toStream: () => {
            throw new Error("Unexpected stream");
          },
        });
        const httpClient: Stripe.HttpClient = {
          getClientName: () => "paid-removal",
          makeRequest: async (...args) => {
            const [, , path, method, , body] = args;
            const url = new URL(path, "https://stripe.invalid");
            if (method !== "GET") mutations.push(`${method} ${url.pathname}`);
            if (url.pathname === "/v1/events") {
              if (mode === "createChangedPlan") {
                await runWithServices(
                  db.serializableTransaction((tx) =>
                    Effect.gen(function* () {
                      yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
                        requestedPlanId: "changed-plan",
                      });
                    }),
                  ),
                );
              }
              const event = {
                type: "subscription_schedule.created",
                livemode: false,
                request: { idempotency_key: requestId },
                data: {
                  object: {
                    ...schedule(),
                    ...(mode === "createWrongOwner" ? { customer: "cus_other" } : {}),
                  },
                },
              };
              return reply({
                object: "list",
                has_more: false,
                data:
                  mode === "createMissing" || mode === "createMissingMarkerLost"
                    ? []
                    : mode === "createDuplicate"
                      ? [event, event]
                      : [event],
              });
            }
            if (url.pathname === `/v1/customers/${seed.stripeCustomerId}`) {
              if (method === "DELETE") {
                deleted = true;
                transport.subscription.status = "canceled";
                if (mode !== "lateNonterminal") lateSubscription.status = "canceled";
              }
              return reply({
                id: seed.stripeCustomerId,
                livemode: false,
                ...(deleted ? { deleted: true } : {}),
              });
            }
            if (url.pathname === `/v1/subscription_schedules/${scheduleId}/cancel`) {
              assert.strictEqual(method, "POST");
              const parameters = new URLSearchParams(body);
              assert.strictEqual(parameters.get("invoice_now"), "false");
              assert.strictEqual(parameters.get("prorate"), "false");
              canceled = mode !== "scheduleNonterminal";
              return reply(schedule());
            }
            if (url.pathname === `/v1/subscription_schedules/${scheduleId}`) {
              // The retained update completes before cleanup can cancel the schedule.
              // Its resulting Subscription is absent from the earlier list snapshot.
              if (late) scheduleCompleted = true;
              return reply(schedule());
            }
            if (url.pathname === `/v1/subscriptions/${lateSubscription.id}`)
              return reply(lateSubscription);
            if (["/v1/checkout/sessions", "/v1/subscription_schedules"].includes(url.pathname))
              return reply({ object: "list", data: [], has_more: false });
            if (url.pathname === "/v1/subscriptions")
              return reply({
                object: "list",
                data: deleted ? [] : [transport.subscription],
                has_more: false,
              });
            return transport.httpClient.makeRequest(...args);
          },
        };
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient, maxNetworkRetries: 0 },
        };
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                update: Effect.fnUntraced(function* (table, id, data, updateOptions) {
                  yield* tx.update(table, id, data, updateOptions);
                  if (
                    mode === "createLostCheckpoint" &&
                    Object.is(table, app.synza_stripe_subscription) &&
                    !rejectedCreationCheckpoint
                  ) {
                    const rows = yield* tx.all(
                      app.synza_stripe_subscription.where({ id: seed.operationId }),
                    );
                    if (
                      rows[0]?.retainedRequests?.some(
                        (entry) =>
                          entry.route === "/v1/subscription_schedules" &&
                          entry.outcome === "verifiedResult",
                      )
                    ) {
                      rejectedCreationCheckpoint = true;
                      return yield* new JazzError({
                        operation: "update",
                        cause: new Error("Lost original schedule creation checkpoint."),
                      });
                    }
                  }
                  if (!Object.is(table, app.synza_stripe_customer) || rejectedCheckpoint) return;
                  const rows = yield* tx.all(
                    app.synza_stripe_customer.where({ customerId: seed.customerRowId }),
                  );
                  if (
                    rows[0]?.retainedRequests?.some(
                      (entry) =>
                        entry.route === `/v1/subscription_schedules/${scheduleId}/cancel` &&
                        entry.outcome === "verifiedResult",
                    )
                  ) {
                    rejectedCheckpoint = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: new Error("Lost schedule cleanup checkpoint."),
                    });
                  }
                }),
              }),
            ),
        };
        let result = yield* Effect.result(
          prepareStripeCustomerRemoval(
            mode === "lostCheckpoint" || mode === "createLostCheckpoint"
              ? { ...options, db: failing }
              : options,
            seed.customerRowId,
            removalId,
          ),
        );
        if (
          [
            "createMissing",
            "createMissingMarkerLost",
            "createWrongOwner",
            "createDuplicate",
            "unfinished",
            "wrongOwner",
            "wrongTarget",
            "duplicateStep",
            "wrongMode",
            "wrongMethod",
            "wrongVersion",
            "unownedSchedule",
          ].includes(mode)
        ) {
          assert.strictEqual(result._tag, "Failure");
          assert.isEmpty(mutations);
          assert.deepStrictEqual(yield* billingState(db), before);
          return;
        }
        if (mode === "scheduleNonterminal") {
          assert.strictEqual(result._tag, "Failure");
          assert.isFalse(deleted);
          assert.deepStrictEqual(mutations, [
            `POST /v1/subscription_schedules/${scheduleId}/cancel`,
          ]);
          assert.deepStrictEqual(
            (yield* billingState(db)).stripeSubscriptions,
            before.stripeSubscriptions,
          );
          return;
        }
        if (mode === "createLostCheckpoint") {
          assert.isTrue(rejectedCreationCheckpoint);
          assert.strictEqual(result._tag, "Failure");
          assert.isEmpty(mutations);
          assert.deepStrictEqual(yield* billingState(db), before);
          result = yield* Effect.result(
            prepareStripeCustomerRemoval(options, seed.customerRowId, removalId),
          );
        }
        if (mode === "lostCheckpoint") {
          assert.isTrue(rejectedCheckpoint);
          assert.strictEqual(result._tag, "Failure");
          const pending = (yield* billingState(db)).stripeCustomers[0]!.retainedRequests!;
          const original = pending.find((entry) => entry.route?.endsWith("/cancel"))!;
          assert.strictEqual(original.outcome, "unresolved");
          result = yield* Effect.result(
            prepareStripeCustomerRemoval(options, seed.customerRowId, removalId),
          );
          const recovered = (yield* billingState(db)).stripeCustomers[0]!.retainedRequests!;
          assert.strictEqual(
            recovered.find((entry) => entry.route === original.route)!.requestId,
            original.requestId,
          );
        }
        assert.strictEqual(result._tag, "Success");
        if (result._tag !== "Success") return;
        const prepared = yield* billingState(db);
        if (create) {
          const operation = prepared.stripeSubscriptions.find(
            (row) => row.id === seed.operationId,
          )!;
          assert.strictEqual(operation.accountId, "acct_local");
          assert.strictEqual(operation.livemode, false);
          assert.strictEqual(operation.originalScheduleId, scheduleId);
          assert.strictEqual(operation.scheduleCreateRequestId, requestId);
          const original = operation.retainedRequests!.find(
            (entry) => entry.requestId === requestId,
          )!;
          assert.deepStrictEqual(original, {
            ...storedRequest,
            outcome: "verifiedResult",
            observedResourceId: scheduleId,
          });
        }
        assert.strictEqual(
          prepared.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "unresolved",
        );
        assert.deepStrictEqual(prepared.subscriptions, before.subscriptions);
        assert.deepStrictEqual(prepared.entitlements, before.entitlements);
        if (mode === "changedBeforeAcceptance") {
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_stripe_subscription, seed.operationId, {
              retainedRequests: [{ ...storedRequest, targetResourceId: "sub_other" }],
            }),
          );
          const acceptance = yield* Effect.result(db.serializableTransaction(result.success));
          assert.strictEqual(acceptance._tag, "Success");
          const blocked = yield* billingState(db);
          assert.strictEqual(
            blocked.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
            "confirmedFailure",
          );
          assert.deepStrictEqual(blocked.subscriptions, before.subscriptions);
          assert.deepStrictEqual(blocked.entitlements, before.entitlements);
          assert.strictEqual(blocked.customers[0]!.removalId, removalId);
          return;
        }
        yield* db.serializableTransaction(result.success);
        const after = yield* billingState(db);
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
          "confirmedFailure",
        );
        assert.strictEqual(
          after.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcomeReason,
          "CUSTOMER_REMOVED",
        );
        assert.deepStrictEqual(after.subscriptions, before.subscriptions);
        assert.deepStrictEqual(after.entitlements, before.entitlements);
        if (!create && !unsent)
          assert.strictEqual(
            after.stripeSubscriptions
              .find((row) => row.id === seed.operationId)!
              .retainedRequests!.find((entry) => entry.requestId === requestId)!.outcome,
            "unresolved",
          );
        assert.deepStrictEqual(mutations, [
          ...((create || update || release) && !late
            ? [`POST /v1/subscription_schedules/${scheduleId}/cancel`]
            : []),
          `DELETE /v1/customers/${seed.stripeCustomerId}`,
        ]);
        if (mode === "lateMutation") {
          const association = after.stripeCustomers[0]!;
          assert.strictEqual(lateSubscription.status, "canceled");
          assert.isFalse(association.retainedRequests!.some((entry) => entry.method === "GET"));
        }
        const retained = after.stripeCustomers[0]!.retainedRequests;
        const completedMutations = [...mutations];
        const retry = yield* prepareStripeCustomerRemoval(options, seed.customerRowId, removalId);
        yield* db.serializableTransaction(retry);
        assert.deepStrictEqual(mutations, completedMutations);
        assert.deepStrictEqual(
          (yield* billingState(db)).stripeCustomers[0]!.retainedRequests,
          retained,
        );
        yield* db.serializableTransaction((tx) =>
          deleteStripeOwnedRecords(tx, app, seed.customerRowId, removalId),
        );
        const removed = yield* billingState(db);
        assert.isEmpty(removed.stripeSubscriptions);
        assert.isEmpty(removed.stripeCustomers);
        assert.deepStrictEqual(removed.subscriptions, before.subscriptions);
        assert.deepStrictEqual(removed.entitlements, before.entitlements);
      }),
    );
  }
});
