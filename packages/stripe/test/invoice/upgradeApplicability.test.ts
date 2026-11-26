import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type Stripe from "stripe";
import { billingTransaction } from "synza/effect";
import { subscribe } from "../../src/subscription/subscribe.command.ts";
import { consumeInvoiceObservation } from "../../src/invoice/consumeNotification.ts";
import { consumeUpgradeNotification } from "../../src/subscription/consumeUpgradeNotification.ts";
import { receiveWebhookEvent } from "../../src/webhook/receiveEvent.ts";
import { claimWebhookEvent } from "../../src/webhook/attempts.ts";
import type { WebhookProcessingInput } from "../../src/webhook/processing.schema.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  makeUpgradeTransport,
  seedUpgradePurchase,
  upgradeInput,
} from "../fixtures/upgradePurchase.fixture.ts";
import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";

// @lat: [[stripeNotifications#Notifications and reconciliation]]
// @lat: [[stripe#Subscription operations]]
// Real Jazz acceptance and SDK HTTP doubles. Inputs represent verified snapshots;
// these cases do not verify signatures or contact Stripe.
describe("external invoice after an accepted upgrade", () => {
  it.effect.each([
    {
      name: "observes copied metadata without replacing the bound invoice",
      envelope: "upgrade",
      originalRequestKey: false,
      boundInvoice: false,
    },
    {
      name: "blocks an original request key that contradicts the bound invoice",
      envelope: "upgrade",
      originalRequestKey: true,
      boundInvoice: false,
    },
    {
      name: "observes an invoice hint with copied metadata without replacing the bound invoice",
      envelope: "invoice",
      originalRequestKey: false,
      boundInvoice: false,
    },
    {
      name: "blocks an invoice hint whose original request key contradicts the bound invoice",
      envelope: "invoice",
      originalRequestKey: true,
      boundInvoice: false,
    },
    {
      name: "blocks a bound invoice hint without historical lines",
      envelope: "invoice",
      originalRequestKey: false,
      boundInvoice: true,
    },
    {
      name: "rechecks legacy upgrade applicability after the external invoice read",
      envelope: "upgrade",
      originalRequestKey: false,
      boundInvoice: false,
      race: true,
    },
    {
      name: "rechecks invoice hint applicability after the external invoice read",
      envelope: "invoice",
      originalRequestKey: false,
      boundInvoice: false,
      race: true,
    },
  ] as const)("$name", (scenario) =>
    Effect.gen(function* () {
      const { envelope, originalRequestKey, boundInvoice } = scenario;
      const race = "race" in scenario && scenario.race;
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      const db = yield* openWebhookStore();
      const seed = yield* seedUpgradePurchase(db);
      const transport = makeUpgradeTransport(seed);
      transport.invoiceMetadataMode = "target";
      const options = {
        db,
        tables: app,
        apiKey: "unused-local-key",
        approvedReturnOrigins: ["https://example.test"],
        stripeConfig: { httpClient: transport.httpClient },
      };
      const purchase = {
        customerId: seed.customerId,
        planId: "higher",
        requestKey: seed.requestKey,
        successUrl: "https://example.test/success",
        cancelUrl: "https://example.test/cancel",
      };
      assert.strictEqual((yield* subscribe(options, purchase)).status, "interaction_required");
      transport.pay();
      transport.apply();
      assert.strictEqual((yield* subscribe(options, purchase)).status, "accepted");
      const operation = (yield* db.all(
        app.synza_stripe_subscription.where({ id: seed.operationId }),
      ))[0]!;
      const request = operation.retainedRequests!.find(
        (entry) => entry.upgradeContext !== undefined,
      )!;
      assert.strictEqual(operation.outcome, "accepted");
      assert.isNotNull(operation.resultAssignmentId);
      assert.strictEqual(request.observedResourceId, transport.invoice.id);
      assert.strictEqual(
        transport.invoice.parent.subscription_details.metadata.synza_request_id,
        request.requestId,
      );
      const externalInvoice = {
        ...structuredClone(transport.invoice),
        id: "in_external_update",
        status: "open",
        total: 7301,
        amount_due: 7301,
        amount_paid: 0,
        amount_remaining: 7301,
        hosted_invoice_url: "https://invoice.stripe.test/in_external_update",
      };
      transport.additionalInvoices.push(externalInvoice);
      let changedState: Effect.Success<ReturnType<typeof billingState>> | undefined;
      const httpClient: Stripe.HttpClient = {
        getClientName: () => "external-upgrade-observation",
        makeRequest: async (...args) => {
          const response = await transport.httpClient.makeRequest(...args);
          const url = new URL(args[2], "https://stripe.invalid");
          if (race && !changedState && url.pathname === `/v1/invoices/${externalInvoice.id}`) {
            // @lat: [[stripeNotifications#Notifications and reconciliation]]
            // Applicability can change after provider reads but before acceptance.
            await runPromise(
              billingTransaction(db, (tx) =>
                tx.update(app.synza_stripe_subscription, operation.id, {
                  outcome: "unresolved",
                  resultAssignmentId: null,
                  retainedRequests: operation.retainedRequests!.map((retained) => {
                    if (retained.requestId !== request.requestId) return retained;
                    const unbound = { ...retained };
                    delete unbound.observedResourceId;
                    return unbound;
                  }),
                }),
              ),
            );
            changedState = await runPromise(billingState(db));
          }
          if (
            url.pathname !== "/v1/invoice_payments" ||
            url.searchParams.get("invoice") !== externalInvoice.id
          )
            return response;
          const page = {
            object: "list",
            url: url.pathname,
            data: [],
            has_more: false,
          };
          return {
            ...response,
            getRawResponse: () => page,
            toJSON: async () => page,
          };
        },
      };
      let notifications = 0;
      const observationOptions = {
        ...options,
        stripeConfig: { httpClient },
        on: {
          "customer.updated": () => {
            notifications++;
          },
        },
      };
      const originalInput = upgradeInput(seed, transport);
      const legacyInput = {
        ...originalInput,
        invoiceId: boundInvoice ? transport.invoice.id : externalInvoice.id,
        requestKey: originalRequestKey ? request.requestId : null,
        metadata: { ...externalInvoice.parent.subscription_details.metadata },
        webhookIdentities: {
          ...originalInput.webhookIdentities,
          type: "invoice.updated" as const,
        },
      };
      const input: WebhookProcessingInput =
        envelope === "upgrade"
          ? legacyInput
          : {
              version: 1,
              kind: "invoice",
              webhookIdentities: {
                eventId: legacyInput.webhookIdentities.eventId,
                type: legacyInput.webhookIdentities.type,
                apiVersion: legacyInput.webhookIdentities.apiVersion,
                accountId: legacyInput.webhookIdentities.accountId,
                livemode: legacyInput.webhookIdentities.livemode,
                stripeCustomerId: legacyInput.webhookIdentities.stripeCustomerId,
              },
              invoiceId: legacyInput.invoiceId,
              possibleUpgrade: {
                subscriptionId: legacyInput.webhookIdentities.subscriptionId,
                requestKey: legacyInput.requestKey,
                metadata: legacyInput.metadata,
              },
              deletedInvoice: null,
            };
      const consume =
        envelope === "upgrade" ? consumeUpgradeNotification : consumeInvoiceObservation;
      const receipt = yield* receiveWebhookEvent(observationOptions, input);
      const claim = yield* claimWebhookEvent(observationOptions, receipt);
      assert(claim);
      const before = yield* billingState(db);
      const originalInvoice = before.stripeInvoices.find(
        (row) => row.invoiceId === transport.invoice.id,
      )!;
      assert.isNotNull(originalInvoice.lineEvidence);
      assert.isTrue(
        originalInvoice.lineEvidence!.some(
          (line) =>
            line.operationId === operation.id && line.assignmentId === operation.resultAssignmentId,
        ),
      );
      const mutations = transport.mutations.length;
      const reads = transport.requests.length;

      if (originalRequestKey || boundInvoice || race) {
        const error = yield* Effect.flip(consume(observationOptions, claim));
        assert.strictEqual(
          error.code,
          race && envelope === "upgrade" ? "CONFLICT" : "OUTCOME_UNKNOWN",
        );
        const after = yield* billingState(db);
        if (race) {
          assert.isDefined(changedState);
          assert.deepStrictEqual(after, changedState);
          const changedOperation = (yield* db.all(
            app.synza_stripe_subscription.where({ id: operation.id }),
          ))[0]!;
          assert.strictEqual(changedOperation.requestKey, operation.requestKey);
          const retained = changedOperation.retainedRequests!.find(
            (entry) => entry.requestId === request.requestId,
          )!;
          const { observedResourceId: _boundInvoiceId, ...originalRequest } = request;
          assert.deepStrictEqual(retained, originalRequest);
          assert.isFalse(after.stripeInvoices.some((row) => row.invoiceId === externalInvoice.id));
        } else {
          assert.deepStrictEqual(after, before);
        }
        assert.strictEqual(
          after.webhookEvents.find((row) => row.id === receipt.eventRowId)!.status,
          "processing",
        );
      } else {
        assert.deepStrictEqual(yield* consume(observationOptions, claim), { changed: false });
        const after = yield* billingState(db);
        const {
          stripeInvoices: beforeInvoices,
          webhookEvents: _beforeEvents,
          ...beforeBusiness
        } = before;
        const {
          stripeInvoices: afterInvoices,
          webhookEvents: _afterEvents,
          ...afterBusiness
        } = after;
        assert.deepStrictEqual(afterBusiness, beforeBusiness);
        assert.deepStrictEqual(
          afterInvoices.filter((row) => row.invoiceId !== externalInvoice.id),
          beforeInvoices,
        );
        const observed = afterInvoices.find((row) => row.invoiceId === externalInvoice.id)!;
        assert.isDefined(observed);
        assert.deepInclude(observed, {
          invoiceId: externalInvoice.id,
          customerId: seed.customerRowId,
          number: externalInvoice.number,
          description: externalInvoice.description,
          hostedUrl: externalInvoice.hosted_invoice_url,
          createdAt: new Date(externalInvoice.created * 1000),
          periodStartAt: new Date(externalInvoice.period_start * 1000),
          periodEndAt: new Date(externalInvoice.period_end * 1000),
          currency: "usd",
          status: "open",
          total: 7301n,
          amountPaid: 0n,
          amountRemaining: 7301n,
          paymentSummaries: [],
          lineEvidence: null,
        });
        assert.strictEqual(
          after.webhookEvents.find((row) => row.id === receipt.eventRowId)!.status,
          "processed",
        );
        assert.isTrue(
          transport.requests
            .slice(reads)
            .some(
              (entry) =>
                new URL(entry.path, "https://stripe.invalid").pathname ===
                `/v1/invoices/${externalInvoice.id}`,
            ),
        );
      }
      assert.strictEqual(notifications, 0);
      assert.strictEqual(transport.mutations.length, mutations);
      assert.isFalse(
        transport.requests.slice(reads).some((entry) => {
          const path = new URL(entry.path, "https://stripe.invalid").pathname;
          return path === `/v1/invoices/${transport.invoice.id}` || path.startsWith("/v1/charges/");
        }),
      );
    }),
  );
});
