import { Deferred, Effect, Fiber } from "effect";
import type { JazzDb, JazzError } from "jazz-tools/effect";
import { expect, it } from "vitest";

import { SynzaError } from "synza/error";
import { subscribe } from "synza/subscription";

import { billingTransaction } from "../../src/jazz/billingTransaction.ts";
import { CompletionConflict, CompletionEvidenceInvalid } from "../../src/subscriptions/complete.ts";
import type { PurchaseIntegration } from "../../src/subscriptions/integration.ts";
import { selectSubscription } from "../../src/subscriptions/select.ts";
import { billingStorage } from "../support/billing.ts";

// @lat: [[storage#Purchase admission]], [[purchases#Reentry and replay]]
it("confirms one captured admission before concurrent continuation and retains its exact version on reentry", async () => {
  const { jazz, db, tables } = await billingStorage();
  try {
    const original = await Effect.runPromise(
      billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          const customer = yield* tx.insert(tables.synza_customers, { customerId: "admission" });
          const version = yield* tx.insert(tables.synza_products, {
            planId: "paid",
            version: 1n,
            amountMinor: 1000n,
            currency: "usd",
            billingInterval: "month",
            taxTreatment: "exclusive",
            publishedAt: new Date(),
          });
          return { customer, version };
        }),
      ),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const bothCommitted = yield* Deferred.make<void>();
          const confirm = yield* Deferred.make<void>();
          let committed = 0;
          const continued: { readonly id: string; readonly versionId: string }[] = [];
          const delayedConfirmation: JazzDb = {
            ...db,
            serializableTransaction: (body) =>
              db.serializableTransaction(body).pipe(
                Effect.tap(() =>
                  Effect.gen(function* () {
                    committed += 1;
                    if (committed === 2) yield* Deferred.succeed(bothCommitted, undefined);
                    yield* Deferred.await(confirm);
                  }),
                ),
              ),
          };
          const integration: PurchaseIntegration<JazzError> = {
            hasUnresolvedRequests: () => Effect.succeed(false),
            readSource: () => Effect.succeed({ hasBinding: false, futureIntent: "unknown" }),
            assertExecutable: () => Effect.void,
            continuePurchase: Effect.fnUntraced(function* (operationId) {
              const rows = yield* db.all(tables.synza_purchases.where({ id: operationId }));
              expect(rows).toHaveLength(1);
              continued.push({ id: operationId, versionId: rows[0]!.planVersionId });
              return {
                changed: false,
                result: { status: "pending" as const, paymentUrl: null, requiredAction: null },
              };
            }),
          };
          const input = {
            customerId: "admission",
            planId: "paid",
            requestKey: "original-key",
            successUrl: "https://app.example/success",
            cancelUrl: "https://app.example/cancel",
          };
          const options = {
            db: delayedConfirmation,
            tables,
            integration,
            approvedReturnOrigins: ["https://app.example"],
          };
          const first = yield* Effect.forkChild(selectSubscription(options, input));
          const second = yield* Effect.forkChild(selectSubscription(options, input));
          yield* Deferred.await(bothCommitted);
          expect(continued).toEqual([]);
          const [purchase] = yield* db.all(tables.synza_purchases);
          expect(purchase).toMatchObject({
            customerId: original.customer.id,
            planVersionId: original.version.id,
            requestKey: input.requestKey,
            outcome: "unresolved",
            resultAssignmentId: null,
          });
          expect(yield* db.all(tables.synza_purchases)).toHaveLength(1);
          expect(yield* db.all(tables.synza_subscriptions)).toEqual([]);
          yield* billingTransaction(db, (tx) =>
            tx.insert(tables.synza_products, {
              planId: "paid",
              version: 2n,
              amountMinor: 2000n,
              currency: "usd",
              billingInterval: "month",
              taxTreatment: "exclusive",
              publishedAt: new Date(),
            }),
          );
          yield* Deferred.succeed(confirm, undefined);
          const results = [yield* Fiber.join(first), yield* Fiber.join(second)];
          expect(results.map((result) => result.result)).toEqual([
            { status: "pending", paymentUrl: null, requiredAction: null },
            { status: "pending", paymentUrl: null, requiredAction: null },
          ]);
          const reentry = yield* selectSubscription({ ...options, db }, input);
          expect(reentry.result).toEqual(results[0]!.result);
          expect(continued).toEqual([
            { id: purchase!.id, versionId: original.version.id },
            { id: purchase!.id, versionId: original.version.id },
            { id: purchase!.id, versionId: original.version.id },
          ]);
          expect(yield* db.all(tables.synza_purchases)).toEqual([purchase]);
        }),
      ),
    );
  } finally {
    await jazz.close();
  }
});

// @lat: [[application#Compatibility and replacement]], [[billingApi#Shared errors]]
it("preserves foreign integration failures at the direct public boundary without changing native selection", async () => {
  const { jazz, db, tables } = await billingStorage();
  try {
    await Effect.runPromise(
      billingTransaction(db, (tx) =>
        Effect.gen(function* () {
          yield* tx.insert(tables.synza_customers, { customerId: "foreign-failure" });
          yield* tx.insert(tables.synza_products, {
            planId: "paid",
            version: 1n,
            amountMinor: 1000n,
            currency: "usd",
            billingInterval: "month",
            taxTreatment: "exclusive",
            publishedAt: new Date(),
          });
        }),
      ),
    );
    const original = new SynzaError({ code: "CONFLICT", message: "Original public failure." });
    const cases = [
      { failure: { _tag: "ProviderUnavailable", detail: "secret" }, code: "SERVICE_UNAVAILABLE" },
      { failure: new Error("secret"), code: "INTERNAL_ERROR" },
      { failure: original, code: "CONFLICT" },
      { failure: new CompletionEvidenceInvalid({ reason: "secret" }), code: "OUTCOME_UNKNOWN" },
      { failure: new CompletionConflict({ reason: "secret" }), code: "CONFLICT" },
    ];
    let callbacks = 0;
    for (const { failure, code } of cases) {
      const integration: PurchaseIntegration<unknown> = {
        hasUnresolvedRequests: () => Effect.succeed(false),
        readSource: () => Effect.succeed({ hasBinding: false, futureIntent: "unknown" }),
        assertExecutable: () => Effect.fail(failure),
        continuePurchase: () => Effect.die("Failed admission reached provider continuation."),
      };
      const options = {
        db,
        tables,
        integration,
        approvedReturnOrigins: ["https://app.example"],
        reads: { subscriptions: () => Effect.succeed(new Map()) },
        on: {
          "customer.updated": () => {
            callbacks += 1;
          },
        },
      };
      const input = {
        customerId: "foreign-failure",
        planId: "paid",
        requestKey: "original",
        successUrl: "https://app.example/success",
        cancelUrl: "https://app.example/cancel",
      };
      const native = await Effect.runPromise(selectSubscription(options, input).pipe(Effect.flip));
      expect(native).toBe(failure);
      const projected = await Effect.runPromise(subscribe(options, input).pipe(Effect.flip));
      expect(projected.code).toBe(code);
      expect(projected.message).not.toContain("secret");
      if (failure === original) expect(projected).toBe(original);
    }
    expect(callbacks).toBe(0);
    expect(await Effect.runPromise(db.all(tables.synza_purchases))).toEqual([]);
    expect(await Effect.runPromise(db.all(tables.synza_subscriptions))).toEqual([]);
  } finally {
    await jazz.close();
  }
});
