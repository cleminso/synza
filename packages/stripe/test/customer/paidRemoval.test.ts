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
    "createReorderedIntent",
    "createChangedIntent",
    "badCurrentMetadata",
    "changedBeforeAcceptance",
    "unownedSchedule",
    "scheduleCreated",
    "scheduleRenewedEnded",
    "scheduleMissingPeriod",
    "scheduleConflictingPeriod",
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
          "scheduleMissingPeriod",
          "scheduleConflictingPeriod",
        ].includes(mode);
        const release = mode === "resumeRelease";
        const step = free ? "cancelAtPeriodEnd" : "clearCancellation";
        let request: RequestStep = {
          requestId,
          outcome: "unresolved",
          accountId: "acct_local",
          livemode: false,
          method: "POST",
          apiVersion: stripeRequestOptions.apiVersion,
          idempotencyKey: requestId,
          firstAttemptAt: new Date(scheduledAt).toISOString(),
          ...(mode === "unfinished"
            ? {}
            : { senderFinishedAt: new Date(scheduledAt).toISOString() }),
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
        if (mode === "duplicateStep") {
          const duplicateId = crypto.randomUUID();
          retainedRequests.push({
            ...storedRequest,
            requestId: duplicateId,
            idempotencyKey: duplicateId,
            parameters: {
              ...request.parameters,
              metadata: { ...metadata(step), synza_request_id: duplicateId },
            },
          });
        }
        if (mode === "scheduleCreated") {
          const createId = crypto.randomUUID();
          const { targetResourceId: _, ...creation } = storedRequest;
          retainedRequests.unshift({
            ...creation,
            requestId: createId,
            idempotencyKey: createId,
            route: "/v1/subscription_schedules",
            outcome: "verifiedResult",
            observedResourceId: scheduleId,
            outcomeObservedAt: new Date(scheduledAt).toISOString(),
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
            if (mode === "scheduleMissingPeriod" || mode === "scheduleConflictingPeriod") {
              const invoices = yield* tx.all(
                app.synza_stripe_invoice.where({ customerId: seed.customerRowId }),
              );
              const sourceInvoice = invoices.find((invoice) => invoice.invoiceId === "in_source")!;
              const originalLine = sourceInvoice.lineEvidence![0]!;
              yield* tx.update(app.synza_stripe_invoice, sourceInvoice.id, {
                lineEvidence:
                  mode === "scheduleMissingPeriod"
                    ? []
                    : [
                        originalLine,
                        {
                          ...originalLine,
                          lineId: "il_conflicting_period",
                          periodEndsAt: new Date(boundary + 1000).toISOString(),
                        },
                      ],
              });
            }
            if (mode !== "scheduleRenewedEnded")
              yield* tx.update(app.synza_customers, seed.customerRowId, { removalId });
            // The source fixture has an accepted scheduled Free target. It also proves
            // ownership of a schedule released by the interrupted resume.
            if (release || (update && mode !== "unownedSchedule" && mode !== "scheduleCreated"))
              yield* tx.update(app.synza_stripe_subscription, seed.futureOperationId, {
                subscriptionScheduleId: scheduleId,
              });
            yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
              requestedTransition: resume ? "resume" : "selectPlan",
              planVersionId: targetVersionId,
              capturedIntent: {
                planId,
                successUrl: "https://example.test/success",
                cancelUrl: "https://example.test/cancel",
              },
              retainedRequests,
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
              (invoice) =>
                invoice.invoiceId === "in_renewal" &&
                invoice.lineEvidence?.some(
                  (line) => line.periodEndsAt === new Date(renewalEndsAt).toISOString(),
                ),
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
            version: 1,
            kind: "lifecycle",
            webhookIdentities: {
              ...seed.input.webhookIdentities,
              eventId: "evt_removal_source_ended_after_renewal",
              type: "customer.subscription.deleted",
            },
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
          assert.deepStrictEqual(
            ended.stripeSubscriptions.find((row) => row.id === seed.sourceOperationId)!.itemPeriods,
            [
              {
                subscriptionItemId: seed.subscriptionItemId,
                periodStartAt: new Date(boundary).toISOString(),
                periodEndAt: new Date(renewalEndsAt).toISOString(),
              },
            ],
          );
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
              if (mode === "createReorderedIntent" || mode === "createChangedIntent") {
                await runWithServices(
                  db.serializableTransaction((tx) =>
                    Effect.gen(function* () {
                      const rows = yield* tx.all(
                        app.synza_stripe_subscription.where({ id: seed.operationId }),
                      );
                      const intent = rows[0]!.capturedIntent!;
                      yield* tx.update(app.synza_stripe_subscription, seed.operationId, {
                        capturedIntent:
                          mode === "createReorderedIntent"
                            ? {
                                cancelUrl: intent.cancelUrl,
                                successUrl: intent.successUrl,
                                planId: intent.planId,
                              }
                            : { ...intent, successUrl: "https://example.test/changed" },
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
                  mode === "createMissing"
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
            "createWrongOwner",
            "createDuplicate",
            "unfinished",
            "wrongOwner",
            "wrongTarget",
            "extraParameter",
            "duplicateStep",
            "wrongMode",
            "wrongMethod",
            "wrongVersion",
            "wrongMetadata",
            "unsafeSchedule",
            "badCurrentMetadata",
            "unownedSchedule",
            "freeUngrouped",
            "scheduleUngrouped",
            "scheduleMissingPeriod",
            "scheduleConflictingPeriod",
          ].includes(mode)
        ) {
          assert.strictEqual(result._tag, "Failure");
          assert.isEmpty(mutations);
          assert.deepStrictEqual(yield* billingState(db), before);
          return;
        }
        if (mode === "createChangedIntent") {
          assert.strictEqual(result._tag, "Failure");
          assert.isEmpty(mutations);
          const changed = yield* billingState(db);
          assert.deepStrictEqual(changed.subscriptions, before.subscriptions);
          assert.deepStrictEqual(changed.entitlements, before.entitlements);
          assert.deepStrictEqual(
            changed.stripeSubscriptions.find((row) => row.id === seed.operationId)!
              .retainedRequests,
            before.stripeSubscriptions.find((row) => row.id === seed.operationId)!.retainedRequests,
          );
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
        if (mode === "lateNonterminal") {
          assert.strictEqual(result._tag, "Failure");
          const blocked = yield* billingState(db);
          const association = blocked.stripeCustomers[0]!;
          assert.include(association.removalCleanup!.subscriptionIds, lateSubscription.id);
          assert.isTrue(deleted);
          assert.deepStrictEqual(blocked.stripeSubscriptions, before.stripeSubscriptions);
          assert.deepStrictEqual(blocked.subscriptions, before.subscriptions);
          assert.deepStrictEqual(blocked.entitlements, before.entitlements);
          assert.deepStrictEqual(mutations, [`DELETE /v1/customers/${seed.stripeCustomerId}`]);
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
          const original = prepared.stripeSubscriptions
            .find((row) => row.id === seed.operationId)!
            .retainedRequests!.find((entry) => entry.requestId === requestId)!;
          assert.isString(original.outcomeObservedAt);
          assert.deepStrictEqual(original, {
            ...storedRequest,
            outcome: "verifiedResult",
            observedResourceId: scheduleId,
            outcomeObservedAt: original.outcomeObservedAt,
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
          assert.strictEqual(acceptance._tag, "Failure");
          const blocked = yield* billingState(db);
          assert.strictEqual(
            blocked.stripeSubscriptions.find((row) => row.id === seed.operationId)!.outcome,
            "unresolved",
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
          assert.include(association.removalCleanup!.subscriptionIds, lateSubscription.id);
          assert.strictEqual(lateSubscription.status, "canceled");
          assert.isTrue(
            association.retainedRequests!.some(
              (entry) =>
                entry.method === "GET" &&
                entry.targetResourceId === lateSubscription.id &&
                entry.observedResourceId === lateSubscription.id &&
                entry.outcome === "verifiedResult",
            ),
          );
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
