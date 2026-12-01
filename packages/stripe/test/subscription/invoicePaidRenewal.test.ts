import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { JazzError, type JazzDb } from "jazz-tools/effect";

import { SynzaError } from "synza";

import { WebhookAcceptanceUnknown } from "#webhook/acceptance.ts";
import { claimWebhookEvent, webhookClaimLeaseMilliseconds } from "#webhook/attempts.ts";
import { consumeInvoicePaid } from "#webhook/consumeInvoicePaid.ts";
import { receiveWebhookEvent } from "#webhook/receiveEvent.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import {
  assertRenewedAllowances,
  makeInvoicePaidTransport,
  renewalEndsAt,
  seedInvoicePaid,
} from "../fixtures/invoicePaid.fixture.ts";
import { boundary, sourceStartsAt } from "../fixtures/scheduledFree.fixture.ts";

// @lat: [[stripeExecution#Processing and recovery decisions]]
// Native Jazz acceptance and provider HTTP doubles; no live settlement or signatures.
describe("invoice.paid renewal acceptance", () => {
  it.effect("rejects noncontiguous settlement without retaining its invoice observation", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      yield* TestClock.setTime(boundary + 1000);
      const startsAt = boundary / 1000 + 1;
      const input = {
        ...seed.input,
        lines: [{ ...seed.input.lines[0], periodStartsAt: startsAt }],
      };
      const transport = makeInvoicePaidTransport(seed);
      transport.line.period.start = startsAt;
      transport.invoice.period_start = startsAt;
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
      const claim = (yield* claimWebhookEvent({ db, tables: app }, receipt))!;
      const before = yield* billingState(db);
      const error = yield* Effect.flip(
        consumeInvoicePaid(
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
    }),
  );

  it.effect(
    "accepts coverage, Allowances, invoice evidence and completion together; replays without reads",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        yield* TestClock.setTime(boundary);
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, seed.input);
        const claim = yield* claimWebhookEvent({ db, tables: app }, receipt);
        assert.isNotNull(claim);
        // Expiry permits replacement but does not revoke an unreplaced claim.
        yield* TestClock.setTime(boundary + webhookClaimLeaseMilliseconds);
        const transport = makeInvoicePaidTransport(seed);
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        const before = yield* billingState(db);
        assert.deepStrictEqual(yield* consumeInvoicePaid(options, claim!), { changed: false });
        const after = yield* billingState(db);
        const assignment = after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!;
        assert.deepStrictEqual(assignment.effectiveAt, new Date(sourceStartsAt));
        assert.deepStrictEqual(assignment.coverageEndsAt, new Date(renewalEndsAt));
        assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        assert.lengthOf(after.entitlements, before.entitlements.length);
        assertRenewedAllowances(before, after, seed);
        assert.lengthOf(after.stripeInvoices, 1);
        assert.strictEqual(after.stripeInvoices[0]!.invoiceId, seed.input.invoiceId);
        assert.strictEqual(after.stripeInvoices[0]!.amountPaid, 2000n);
        assert.deepStrictEqual(after.stripeInvoices[0]!.lineEvidence, [
          {
            lineId: "il_renewal",
            operationId: seed.sourceOperationId,
            assignmentId: seed.sourceAssignmentId,
            subscriptionId: seed.subscriptionId,
            subscriptionItemId: seed.subscriptionItemId,
            priceId: seed.stripePriceId,
            periodStartsAt: new Date(boundary).toISOString(),
            periodEndsAt: new Date(renewalEndsAt).toISOString(),
            proration: false,
          },
        ]);
        assert.strictEqual(after.webhookEvents[0]!.status, "processed");
        assert.isNull(after.webhookEvents[0]!.claimId);
        const reads = transport.requests.length;
        assert.deepStrictEqual(yield* consumeInvoicePaid(options, claim!), { changed: false });
        assert.deepStrictEqual(yield* billingState(db), after);
        assert.strictEqual(transport.requests.length, reads);
        assert(transport.requests.every((request) => request.method === "GET"));
      }),
  );

  // @lat: [[stripe#Operation identity and correlation]]
  it.effect("rejects a mismatched renewal item during binding before provider reads", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      yield* TestClock.setTime(boundary);
      const input = {
        ...seed.input,
        lines: [{ ...seed.input.lines[0], subscriptionItemId: "si_unrelated" }],
      };
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, input);
      const claim = (yield* claimWebhookEvent({ db, tables: app }, receipt))!;
      const transport = makeInvoicePaidTransport(seed);
      const before = yield* billingState(db);
      const error = yield* Effect.flip(
        consumeInvoicePaid(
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
      assert.lengthOf(transport.requests, 0);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect("rejects a replaced claim before provider reads", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      yield* TestClock.setTime(boundary);
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, seed.input);
      const claim = (yield* claimWebhookEvent({ db, tables: app }, receipt))!;
      yield* TestClock.setTime(boundary + webhookClaimLeaseMilliseconds);
      const replacement = yield* claimWebhookEvent({ db, tables: app }, receipt);
      assert.isNotNull(replacement);
      assert.notStrictEqual(replacement!.claimId, claim.claimId);
      const transport = makeInvoicePaidTransport(seed);
      const before = yield* billingState(db);
      const error = yield* Effect.flip(
        consumeInvoicePaid(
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
      assert.lengthOf(transport.requests, 0);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect.each(["claim", "input", "processedInput", "operation"] as const)(
    "rejects changed %s during provider verification without accepting billing effects",
    (changed) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        yield* TestClock.setTime(boundary);
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, seed.input);
        const claim = (yield* claimWebhookEvent({ db, tables: app }, receipt))!;
        const transport = makeInvoicePaidTransport(seed);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const runWithServices = Effect.runPromiseWith(yield* Effect.context<never>());
        transport.beforeInvoiceRead = () =>
          runWithServices(
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
          );
        const worker = yield* Effect.forkChild(
          Effect.flip(
            consumeInvoicePaid(
              {
                db,
                tables: app,
                apiKey: "unused-local-key",
                stripeConfig: { httpClient: transport.httpClient },
              },
              claim,
            ),
          ),
        );
        yield* Deferred.await(entered);
        if (changed === "claim") {
          yield* TestClock.setTime(boundary + webhookClaimLeaseMilliseconds);
          const replacement = yield* claimWebhookEvent({ db, tables: app }, claim);
          assert.isNotNull(replacement);
          assert.notStrictEqual(replacement!.claimId, claim.claimId);
        } else if (changed === "operation") {
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_stripe_subscription, seed.sourceOperationId, {
              cancelAtPeriodEnd: true,
              updatedAt: new Date(boundary + 1),
            }),
          );
        } else {
          yield* db.serializableTransaction((tx) =>
            tx.update(app.synza_stripe_webhook_event, claim.eventRowId, {
              processingInput: {
                ...seed.input,
                invoiceId: "in_substituted",
                lines: [...seed.input.lines],
              },
              ...(changed === "processedInput"
                ? {
                    status: "processed" as const,
                    claimId: null,
                    claimedAt: null,
                    processedAt: new Date(boundary),
                  }
                : {}),
            }),
          );
        }
        const before = yield* billingState(db);
        yield* Deferred.succeed(release, undefined);
        const error = yield* Fiber.join(worker);
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "CONFLICT");
        assert.deepStrictEqual(yield* billingState(db), before);
      }),
  );

  it.effect.each(["invoice", "completion"] as const)(
    "rolls back coverage and Allowances when %s persistence fails, then reenters",
    (failedWrite) =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        yield* TestClock.setTime(boundary);
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, seed.input);
        const claim = (yield* claimWebhookEvent({ db, tables: app }, receipt))!;
        const transport = makeInvoicePaidTransport(seed);
        const before = yield* billingState(db);
        let injected = false;
        const failing: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db.serializableTransaction((tx) =>
              body({
                ...tx,
                insert: Effect.fnUntraced(function* (table, data, options) {
                  const result = yield* tx.insert(table, data, options);
                  if (failedWrite === "invoice" && Object.is(table, app.synza_stripe_invoice)) {
                    injected = true;
                    return yield* new JazzError({
                      operation: "insert",
                      cause: new Error("Injected invoice persistence failure."),
                    });
                  }
                  return result;
                }),
                update: Effect.fnUntraced(function* (table, id, data, options) {
                  yield* tx.update(table, id, data, options);
                  if (failedWrite === "completion" && id === claim.eventRowId) {
                    injected = true;
                    return yield* new JazzError({
                      operation: "update",
                      cause: new Error("Injected completion persistence failure."),
                    });
                  }
                }),
              }),
            ),
        };
        const options = {
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        const error = yield* Effect.flip(consumeInvoicePaid({ ...options, db: failing }, claim));
        assert(error instanceof SynzaError);
        assert.strictEqual(error.code, "SERVICE_UNAVAILABLE");
        assert.isTrue(injected);
        assert.deepStrictEqual(yield* billingState(db), before);
        yield* consumeInvoicePaid({ ...options, db }, claim);
        const accepted = yield* billingState(db);
        assert.lengthOf(accepted.stripeInvoices, 1);
        assert.strictEqual(accepted.webhookEvents[0]!.status, "processed");
        assert.deepStrictEqual(
          accepted.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.coverageEndsAt,
          new Date(renewalEndsAt),
        );
      }),
  );

  it.effect(
    "accepts reordered older settlement without shrinking coverage or repeating Allowances",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        yield* TestClock.setTime(boundary);
        const transport = makeInvoicePaidTransport(seed);
        const options = {
          db,
          tables: app,
          apiKey: "unused-local-key",
          stripeConfig: { httpClient: transport.httpClient },
        };
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, seed.input);
        const claim = (yield* claimWebhookEvent({ db, tables: app }, receipt))!;
        yield* consumeInvoicePaid(options, claim);
        const accepted = yield* billingState(db);
        const older = {
          ...seed.input,
          invoiceId: "in_older",
          webhookIdentities: { ...seed.input.webhookIdentities, eventId: "evt_older" },
          lines: [
            {
              subscriptionItemId: seed.subscriptionItemId,
              periodStartsAt: sourceStartsAt / 1000,
              periodEndsAt: boundary / 1000,
            },
          ] as const,
        };
        const oldTransport = makeInvoicePaidTransport(seed);
        oldTransport.invoice.id = older.invoiceId;
        oldTransport.payment.invoice = older.invoiceId;
        oldTransport.invoice.period_start = sourceStartsAt / 1000;
        oldTransport.invoice.period_end = boundary / 1000;
        oldTransport.line.id = "il_older";
        oldTransport.line.invoice = older.invoiceId;
        oldTransport.line.period = { start: sourceStartsAt / 1000, end: boundary / 1000 };
        const oldReceipt = yield* receiveWebhookEvent({ db, tables: app }, older);
        const oldClaim = (yield* claimWebhookEvent({ db, tables: app }, oldReceipt))!;
        yield* consumeInvoicePaid(
          { ...options, stripeConfig: { httpClient: oldTransport.httpClient } },
          oldClaim,
        );
        const after = yield* billingState(db);
        assert.deepStrictEqual(after.subscriptions, accepted.subscriptions);
        assert.deepStrictEqual(after.entitlements, accepted.entitlements);
        assert.deepStrictEqual(after.customers, accepted.customers);
        assert.deepStrictEqual(after.stripeSubscriptions, accepted.stripeSubscriptions);
        assert.deepStrictEqual(after.reportReceipts, accepted.reportReceipts);
        assert.sameMembers(
          after.stripeInvoices.map((row) => row.invoiceId),
          [seed.input.invoiceId, older.invoiceId],
        );
        assert.deepStrictEqual(
          after.stripeInvoices.find((row) => row.invoiceId === seed.input.invoiceId),
          accepted.stripeInvoices[0],
        );
        const oldInvoice = after.stripeInvoices.find((row) => row.invoiceId === older.invoiceId)!;
        assert.strictEqual(oldInvoice.customerId, seed.customerRowId);
        assert.strictEqual(oldInvoice.amountPaid, 2000n);
        assert.deepStrictEqual(oldInvoice.lineEvidence, [
          {
            lineId: "il_older",
            operationId: seed.sourceOperationId,
            assignmentId: seed.sourceAssignmentId,
            subscriptionId: seed.subscriptionId,
            subscriptionItemId: seed.subscriptionItemId,
            priceId: seed.stripePriceId,
            periodStartsAt: new Date(sourceStartsAt).toISOString(),
            periodEndsAt: new Date(boundary).toISOString(),
            proration: false,
          },
        ]);
        // @lat: [[stripeExecution#Processing and recovery decisions]]
        // Retain both receipt identities and completion evidence for duplicate protection.
        assert.sameMembers(
          after.webhookEvents.map((row) => row.id),
          [receipt.eventRowId, oldReceipt.eventRowId],
        );
        for (const row of after.webhookEvents) assert.strictEqual(row.status, "processed");
      }),
  );

  it.effect("does not classify missing provider evidence as uncertain completion", () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const seed = yield* seedInvoicePaid(db);
      yield* TestClock.setTime(boundary);
      const receipt = yield* receiveWebhookEvent({ db, tables: app }, seed.input);
      const claim = (yield* claimWebhookEvent({ db, tables: app }, receipt))!;
      const transport = makeInvoicePaidTransport(seed);
      transport.line.parent.subscription_item_details.proration = true;
      const before = yield* billingState(db);
      const error = yield* Effect.flip(
        consumeInvoicePaid(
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
      assert.isFalse(error instanceof WebhookAcceptanceUnknown);
      assert.deepStrictEqual(yield* billingState(db), before);
    }),
  );

  it.effect(
    "marks lost completion confirmation and replays accepted state without provider reads",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const seed = yield* seedInvoicePaid(db);
        yield* TestClock.setTime(boundary);
        const receipt = yield* receiveWebhookEvent({ db, tables: app }, seed.input);
        const claim = (yield* claimWebhookEvent({ db, tables: app }, receipt))!;
        const transport = makeInvoicePaidTransport(seed);
        let completed = false;
        const uncertain: JazzDb = {
          ...db,
          serializableTransaction: (body) =>
            db
              .serializableTransaction((tx) =>
                body({
                  ...tx,
                  update: Effect.fnUntraced(function* (table, id, data, options) {
                    yield* tx.update(table, id, data, options);
                    if (id === claim.eventRowId) completed = true;
                  }),
                }),
              )
              .pipe(
                Effect.filterOrFail(
                  () => !completed,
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
        };
        const before = yield* billingState(db);
        const error = yield* Effect.flip(consumeInvoicePaid({ ...options, db: uncertain }, claim));
        assert(error instanceof WebhookAcceptanceUnknown);
        const after = yield* billingState(db);
        assert.deepStrictEqual(
          after.subscriptions.find((row) => row.id === seed.sourceAssignmentId)!.coverageEndsAt,
          new Date(renewalEndsAt),
        );
        assert.deepStrictEqual(after.stripeSubscriptions, before.stripeSubscriptions);
        assert.deepStrictEqual(after.reportReceipts, before.reportReceipts);
        assert.lengthOf(after.entitlements, before.entitlements.length);
        assertRenewedAllowances(before, after, seed);
        assert.deepStrictEqual(
          after.entitlements.filter((row) => row.subscriptionId !== seed.sourceAssignmentId),
          before.entitlements.filter((row) => row.subscriptionId !== seed.sourceAssignmentId),
        );
        assert.lengthOf(after.stripeInvoices, 1);
        assert.strictEqual(after.stripeInvoices[0]!.invoiceId, seed.input.invoiceId);
        assert.strictEqual(after.webhookEvents[0]!.status, "processed");
        const reads = transport.requests.length;
        assert.deepStrictEqual(yield* consumeInvoicePaid({ ...options, db }, claim), {
          changed: false,
        });
        assert.deepStrictEqual(yield* billingState(db), after);
        assert.strictEqual(transport.requests.length, reads);
      }),
  );
});
