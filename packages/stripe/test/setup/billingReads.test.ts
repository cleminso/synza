import { rejects } from "node:assert/strict";

import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Scope } from "effect";

import type { SynzaError } from "synza";

import { makeBillingReads } from "#billing/billing.read.ts";
import { makePurchaseIntegration } from "#subscription/purchase.binding.ts";
import { startSynzaOperations } from "#test/synza/createSynza.ts";

import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";

describe("configured local billing reads", () => {
  // @lat: [[billingReads#Shared contracts]]
  it.live(
    "shares exact results and admission between Effect and Promise without provider work",
    () =>
      Effect.gen(function* () {
        const db = yield* openWebhookStore();
        const scope = yield* Effect.acquireRelease(Scope.make(), (owned) =>
          Scope.close(owned, Exit.void),
        );
        const stopped = yield* Deferred.make<void>();
        const forbidden = () => Effect.die(new Error("Reads must not perform provider work."));
        const instance = yield* startSynzaOperations({
          context: { db, tables: app },
          approvedReturnOrigins: [],
          prepare: Effect.succeed({
            integration: {
              customerProvider: {
                occupiedPlanVersions: () => Effect.succeed([]),
                synchronize: forbidden,
                cleanUp: forbidden,
                deleteOwnedRecords: forbidden,
              },
              purchaseIntegration: makePurchaseIntegration({ db, tables: app }),
              billingReads: makeBillingReads(app),
              createCustomerPortalSession: forbidden,
            },
            handler: () => Effect.succeed(new Response(null, { status: 404 })),
            processor: {
              ready: Effect.void,
              run: Deferred.await(stopped),
              stop: () => {
                Deferred.doneUnsafe(stopped, Effect.void);
              },
            },
          }),
        }).pipe(Scope.provide(scope));
        yield* instance.effects.upsertCustomer({ id: "customer", name: "Billing name" });
        const customer = (yield* db.all(app.synza_customers))[0]!;
        const now = new Date(0);
        yield* db.serializableTransaction((tx) =>
          Effect.gen(function* () {
            yield* tx.insert(app.synza_stripe_invoice, {
              customerId: customer.id,
              invoiceId: "in_local",
              createdAt: now,
              periodStartAt: now,
              periodEndAt: now,
              currency: "usd",
              total: 9007199254740993n,
              amountPaid: 0n,
              amountRemaining: 9007199254740993n,
              recordedAt: now,
              updatedAt: now,
            });
            yield* tx.insert(app.synza_stripe_payment_method, {
              customerId: customer.id,
              paymentMethodId: "pm_local",
              type: "link",
              recordedAt: now,
              updatedAt: now,
            });
          }),
        );
        const before = yield* billingState(db);
        const summary = {
          id: "customer",
          name: "Billing name",
          subscriptions: [],
          entitlements: [],
        };
        assert.deepStrictEqual(yield* instance.effects.getCustomer({ id: "customer" }), summary);
        assert.deepStrictEqual(
          yield* Effect.promise(() => instance.promise.getCustomer({ id: "customer" })),
          summary,
        );
        assert.strictEqual(yield* instance.effects.getCustomer({ id: "missing" }), null);
        const customers = { data: [summary], total: 1, hasMore: false, limit: 50, offset: 0 };
        assert.deepStrictEqual(yield* instance.effects.listCustomers(), customers);
        assert.deepStrictEqual(
          yield* Effect.promise(() => instance.promise.listCustomers()),
          customers,
        );
        const invoices = yield* instance.effects.listInvoices({ customerId: "customer" });
        assert.deepStrictEqual(
          yield* Effect.promise(() => instance.promise.listInvoices({ customerId: "customer" })),
          invoices,
        );
        assert.strictEqual(invoices.data[0]!.total, 9007199254740993n);
        assert.strictEqual(invoices.data[0]!.paymentSummaries, null);
        assert.deepStrictEqual(invoices.data[0]!.createdAt, now);
        const methods = yield* instance.effects.listPaymentMethods({ customerId: "customer" });
        assert.deepStrictEqual(
          yield* Effect.promise(() =>
            instance.promise.listPaymentMethods({ customerId: "customer" }),
          ),
          methods,
        );
        assert.deepStrictEqual(methods.data, [
          {
            paymentMethodId: "pm_local",
            type: "link",
            cardBrand: null,
            cardLast4: null,
            cardExpMonth: null,
            cardExpYear: null,
          },
        ]);
        assert.deepStrictEqual(yield* billingState(db), before);
        yield* Scope.close(scope, Exit.void);
        for (const read of [
          () => instance.effects.getCustomer({ id: "customer" }),
          () => instance.effects.listCustomers(),
          () => instance.effects.listInvoices({ customerId: "customer" }),
          () => instance.effects.listPaymentMethods({ customerId: "customer" }),
        ]) {
          const result = yield* Effect.result<unknown, SynzaError, never>(read());
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure")
            assert.strictEqual(result.failure.code, "SERVICE_UNAVAILABLE");
        }
        for (const read of [
          () => instance.promise.getCustomer({ id: "customer" }),
          () => instance.promise.listCustomers(),
          () => instance.promise.listInvoices({ customerId: "customer" }),
          () => instance.promise.listPaymentMethods({ customerId: "customer" }),
        ]) {
          yield* Effect.promise(() => rejects(read, { code: "SERVICE_UNAVAILABLE" }));
        }
      }),
  );
});
