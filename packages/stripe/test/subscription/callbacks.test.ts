import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import type { JazzDb } from "jazz-tools/effect";
import { feature, plan } from "synza";
import { acceptReadyVersions, retainCatalogVersions, upsertCustomer } from "synza/effect";
import { subscribe } from "../../src/subscription/subscribe.command.ts";
import { app } from "../fixtures/generatedHost/jazz.generated.ts";
import { billingState, openWebhookStore } from "../fixtures/billing.fixture.ts";

// @lat: [[appEvents#Dispatch and failures]]
it.live(
  "notifies the validated Customer when the caller mutates its request during acceptance",
  () =>
    Effect.gen(function* () {
      const db = yield* openWebhookStore();
      const versions = yield* retainCatalogVersions(db, app, {
        plans: [plan({ id: "free", includes: [feature({ id: "access", kind: "boolean" })()] })],
      });
      yield* acceptReadyVersions(db, app, versions, () => Effect.die("Unexpected paid mapping."));
      yield* upsertCustomer(
        db,
        app,
        { id: "original-customer" },
        {
          occupiedPlanVersions: () => Effect.succeed([]),
          synchronize: () => Effect.die("Unexpected provider synchronization."),
          cleanUp: () => Effect.die("Unexpected provider cleanup."),
          deleteOwnedRecords: () => Effect.die("Unexpected provider deletion."),
        },
      );
      const request = {
        customerId: "original-customer",
        planId: "free",
        requestKey: "callback-snapshot",
        successUrl: "https://app.example/success",
        cancelUrl: "https://app.example/cancel",
      };
      const changingDb: JazzDb = {
        ...db,
        serializableTransaction: (body) =>
          db.serializableTransaction((tx) =>
            body(tx).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  request.customerId = "mutated-customer";
                }),
              ),
            ),
          ),
      };
      const notified: string[] = [];
      const result = yield* subscribe(
        {
          db: changingDb,
          tables: app,
          approvedReturnOrigins: ["https://app.example"],
          on: {
            "customer.updated": ({ payload }) => {
              notified.push(payload.customerId);
            },
          },
        },
        request,
      );
      assert.strictEqual(result.status, "accepted");
      assert.strictEqual(request.customerId, "mutated-customer");
      assert.deepStrictEqual(notified, ["original-customer"]);
      const state = yield* billingState(db);
      assert.strictEqual(state.customers[0]!.customerId, "original-customer");
      assert.strictEqual(state.subscriptions[0]!.customerId, state.customers[0]!.id);
    }),
);
